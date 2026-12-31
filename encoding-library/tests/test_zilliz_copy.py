"""The copy of older vectors to the collections by size (adapters.zilliz_copy).

The older collections are filled as the Lambdas filled them (engine_rows). The
cases run over the fake client and over the Milvus server
RAG_TEST_MILVUS_URI names; those that stop the copy at every request, over the
fake one."""
import importlib.util
import json
import sys
import time
import unittest
from unittest import mock
from dataclasses import replace
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

import engine_rows  # noqa: E402
from conformance import database_on_milvus  # noqa: E402
from conformance.fake_milvus import FakeMilvus  # noqa: E402
from encoding_library.adapters import zilliz, zilliz_copy  # noqa: E402
from encoding_library.adapters.memory import MemoryPending, MemoryRecords, MemoryText  # noqa: E402
from encoding_library.adapters.zilliz import ZillizVectors  # noqa: E402
from encoding_library.adapters.zilliz_copy import copy_older  # noqa: E402
from encoding_library.core import Doc, ModelSpec, Rag, RagConfig, StaticRegistry, metrics  # noqa: E402
from encoding_library.core.index.vectors import covers  # noqa: E402
from encoding_library.core.pipeline.ingest import PermissionUnknown  # noqa: E402
from encoding_library.core.pipeline.stores import STATE_FAILED, PendingItem  # noqa: E402
from encoding_library.core.types import WORDS_ONLY, VectorRow  # noqa: E402

HAS_PYMILVUS = importlib.util.find_spec("pymilvus") is not None
P1, P2 = "CU-COPY-A", "CU-COPY-B"
DIMS = 4
ONE = ModelSpec(id="test/one", vendor="test", name="one", dims=DIMS, max_tokens=512)
TWO = replace(ONE, id="test/two", name="two")
WIDE = replace(ONE, id="test/wide", name="wide", dims=6)
SPECS = (ONE, TWO, WIDE)
UNDESCRIBED = "test/undescribed"


class Killed(BaseException):
    """The process was stopped."""


class Hooked:
    """A cluster's client that runs `then(name)` before each request, and `after(name)` when it was answered."""

    def __init__(self, client):
        self.client = client
        self.then = self.after = lambda name: None

    def __getattr__(self, name):
        method = getattr(self.client, name)
        if name in ("create_schema", "prepare_index_params"):
            return method

        def request(*args, **kwargs):
            self.then(name)
            answer = method(*args, **kwargs)
            self.after(name)
            return answer

        return request


def vector(n, dims=DIMS):
    return [1.0, n / 10, *[0.0] * (dims - 2)]


class _Copy(unittest.TestCase):
    def connect(self, collections=None):
        raise NotImplementedError

    def setUp(self):
        super().setUp()
        self.sink = metrics.MemorySink()
        metrics.set_sink(self.sink, strict=True)
        self.addCleanup(metrics.set_sink, metrics.NullSink())
        self.use(self.connect())
        self.allowed = lambda partition, kind: True
        self.records, self.stored, self.kept = MemoryRecords(), {}, []
        # No vendor: a model that was asked for anything would fail the test.
        self.rag = Rag(RagConfig(), text=MemoryText(), vectors=self.vectors, records=self.records, pending=MemoryPending(),
                       vendors={}, registry=StaticRegistry(list(SPECS)),
                       may_embed=lambda partition, kind: self.allowed(partition, kind))

    def use(self, client):
        self.client = client
        self.hooked = Hooked(client)
        self.vectors = ZillizVectors(lambda partition: self.hooked, consistency_level="Strong")

    def older(self, key="a", chunks=("first words", "second words"), *, kind="memory", spec=ONE, partition=P1, record=True,
              version=1, parent=None, **fields):
        parent = parent or ("conv-1" if kind == "conversation" else None)
        rows = engine_rows.lambda_rows(kind, key, [(text, vector(n, spec.dims)) for n, text in enumerate(chunks)],
                                       customer_id=partition, title="Old title", client="web", created_at="2026-01-01",
                                       parent=parent or "", version=version, **fields)
        if record:
            self.record(key, "\n".join(chunks), kind=kind, partition=partition, version=version, parent=parent)
        return engine_rows.lambda_write(self.client, kind, spec.name, spec.dims, rows, vendor="test")

    def record(self, key, text, *, kind="memory", partition=P1, version=1, parent=None, **meta):
        scope = "chat" if kind == "conversation" else None
        self.records.put(Doc(partition, kind, key, text, version=version, scope=scope, parent=parent, created_at="2026-02-02",
                             meta=meta))

    def copy(self, partition=P1, *, limit=10_000, deadline=None):
        def keep(state):
            self.stored[partition] = state
            self.kept.append(state)

        return copy_older(self.rag, self.vectors, partition, stored=self.stored.get(partition), keep=keep, limit=limit,
                          deadline=time.time() + 60 if deadline is None else deadline, undescribed_model=UNDESCRIBED)

    def rows(self, name):
        return self.client.query(collection_name=name, filter='id != ""', output_fields=["*"], consistency_level="Strong", limit=1000)

    def entries(self, spec=ONE):
        name = zilliz.collection_name(spec.dims)
        return self.rows(name) if self.client.has_collection(name) else []

    def held(self, spec=ONE) -> list:
        """What the new collection has, each entry once: a copied one with a plus."""
        return sorted((entry["customer_id"], entry["kind"], entry["family"], entry["item_key"], entry["n"],
                       "+" if zilliz.is_copied(entry["id"]) else "") for entry in self.entries(spec))

    def copied(self, key="a", *, kind="memory", spec=ONE, partition=P1, chunks=2):
        return [(partition, kind, spec.id, key, n, "+") for n in range(chunks)]

    # --- a copy nobody disturbs -------------------------------------------------------
    def test_every_kind_is_copied_with_its_vectors_and_labelled_by_its_record(self):
        for kind in ("conversation", "memory", "instruction", "part"):
            self.older(kind=kind, version=3)
        before = {name: sorted(row["id"] for row in self.rows(name)) for name in self.client.list_collections()}
        report = self.copy()
        self.assertEqual((dict(report.items), report.done, report.looked, report.code, dict(report.skipped)),
                         ({"copied": 4}, True, 4, None, {}))
        for kind in ("conversation", "memory", "instruction", "part"):
            hits = self.vectors.search(P1, ONE, vector(1), kinds=[kind])
            self.assertEqual([(hit.ref.kind, hit.ref.key, hit.ref.n) for hit in hits], [(kind, "a", 1), (kind, "a", 0)])
            self.assertAlmostEqual(hits[0].cosine, 1.0, places=4)
            self.assertEqual((hits[0].scope, hits[0].parent), (("chat", "conv-1") if kind == "conversation" else (None, None)))
            self.assertEqual(hits[0].meta, {"title": "Old title", "client": "web", "created_at": "2026-02-02", "version": 3})
            self.assertEqual(set(self.vectors.texts(P1, [hit.ref for hit in hits], ONE).values()), {"first words", "second words"})
            self.assertEqual(self.vectors.versions(P1, ONE, kind, ["a"]), {"a": 3})
        after = {name: sorted(row["id"] for row in self.rows(name)) for name in before}
        self.assertEqual(after, before)

    def test_a_finished_copy_is_not_made_again(self):
        self.older()
        self.assertTrue(self.copy().done)
        first = self.held()
        self.hooked.then = lambda name: self.assertIn(name, ("list_collections",))
        report = self.copy()
        self.assertEqual((dict(report.items), report.done, report.looked), ({}, True, 0))
        self.hooked.then = lambda name: None
        self.stored.clear()
        self.assertEqual(dict(self.copy().items), {"copied": 1})
        self.assertEqual(self.held(), first)

    def test_customers_models_and_kinds_stay_apart(self):
        for partition in (P1, P2):
            for spec in (ONE, TWO, WIDE):
                for kind in ("memory", "part"):
                    self.older(kind=kind, spec=spec, partition=partition)
        self.assertEqual(dict(self.copy().items), {"copied": 6})
        self.assertEqual({entry[0] for spec in (ONE, WIDE) for entry in self.held(spec)}, {P1})
        self.copy(P2)
        self.assertEqual(sorted(self.client.list_collections())[-2:], ["rag_vectors_4", "rag_vectors_6"])
        for partition in (P1, P2):
            for spec in (ONE, TWO, WIDE):
                for kind in ("memory", "part"):
                    self.assertEqual(self.vectors.count(partition, spec, kind), 2)
                    self.assertEqual({(hit.ref.partition, hit.ref.kind) for hit in self.vectors.search(
                        partition, spec, vector(0, spec.dims), kinds=[kind])}, {(partition, kind)})
        self.assertEqual(self.vectors.models(P1), sorted(spec.id for spec in SPECS))

    def test_a_run_ends_at_its_limit_or_its_deadline_and_the_next_goes_on(self):
        for n in range(7):
            self.older(f"item-{n}")
        with mock.patch.object(zilliz_copy, "GROUP_ROWS", 4):
            self.assertEqual(self.copy(deadline=time.time() - 1).looked, 0)
            looked = []
            while True:
                report = self.copy(limit=3)
                looked.append(report.looked)
                if report.done:
                    break
        self.assertEqual(looked, [4, 3])
        self.assertEqual(self.held(), sorted(entry for n in range(7) for entry in self.copied(f"item-{n}")))

    # --- what is not copied -------------------------------------------------------------
    def test_only_an_items_present_text_is_copied(self):
        self.older("same")
        self.older("edited")
        self.record("edited", "other words", version=2)
        self.older("longer")
        self.record("longer", "first words second words and more")
        self.older("shorter")
        self.record("shorter", "first words")
        self.older("deleted")
        self.records.remove(P1, "memory", "deleted")
        self.older("words-only")
        self.record("words-only", "first words second words", **{WORDS_ONLY: True})
        self.older("newer-than-its-record", kind="part", version=4)
        self.record("newer-than-its-record", "first words second words", kind="part", version=3)
        self.older("elsewhere", kind="conversation", parent="conv-1")
        self.record("elsewhere", "first words second words", kind="conversation", parent="conv-2")
        report = self.copy()
        self.assertEqual(dict(report.items), {"copied": 1, "not_the_items": 7})
        self.assertEqual(self.held(), self.copied("same"))

    def test_an_item_that_was_saved_or_waits_is_left_to_the_save(self):
        for key in ("saved", "waits", "failed"):
            self.older(key)
        self.vectors.upsert(P1, "memory", ONE, [VectorRow("saved", 0, vector(3), text="first words second words")])
        self.rag.pending.upsert(PendingItem(P1, "memory", "waits", 1, "batch"))
        self.rag.pending.upsert(PendingItem(P1, "memory", "failed", 1, "batch"))
        self.rag.pending._rows[(P1, "memory", "failed")] = PendingItem(P1, "memory", "failed", 1, "batch", STATE_FAILED)
        self.assertEqual(dict(self.copy().items), {"has_vectors": 1, "waits": 1, "copied": 1})
        self.assertEqual(self.held(), sorted([*self.copied("failed"), (P1, "memory", ONE.id, "saved", 0, "")]))

    def test_nothing_is_copied_without_permission_and_a_kind_allowed_later_is(self):
        self.older()
        self.older(kind="part")
        self.allowed = lambda partition, kind: kind == "part"
        report = self.copy()
        self.assertEqual((dict(report.items), report.done), ({"copied": 1}, False))
        self.assertEqual(self.held(), self.copied(kind="part"))
        self.allowed = lambda partition, kind: None
        with self.assertRaises(PermissionUnknown):
            self.copy()
        self.allowed = lambda partition, kind: True
        self.assertTrue(self.copy().done)
        self.assertEqual(self.vectors.count(P1, ONE, "memory"), 2)

    def test_a_chunk_stored_in_an_earlier_form_too_is_copied_once(self):
        name = self.older()
        rows = [row for row in self.rows(name) if row["note_value"] == "first words"]
        self.client.insert(collection_name=name, data=[{**rows[0], "id": "a_0", "vector": vector(9)}])
        self.assertEqual(dict(self.copy().items), {"copied": 1})
        self.assertEqual(self.held(), self.copied())
        (first,) = [entry for entry in self.entries() if entry["n"] == 0]
        self.assertAlmostEqual(first["vector"][1], 0.0, places=5)

    def test_a_collection_of_a_model_nobody_knows_or_of_others_is_passed_over(self):
        gone = replace(ONE, id="test/gone", name="gone")
        self.older(spec=gone)
        self.older(spec=replace(TWO, dims=8))
        self.older()
        schema, index_params = engine_rows.lambda_collection(self.client, "memory", DIMS, "")
        self.client.create_collection(collection_name="memory_of_mine", schema=schema, index_params=index_params)
        bare = self.client.create_schema(auto_id=False)
        from pymilvus import DataType
        bare.add_field("id", DataType.VARCHAR, is_primary=True, max_length=64)
        bare.add_field("vector", DataType.FLOAT_VECTOR, dim=DIMS)
        self.client.create_collection(collection_name="memory_bare", schema=bare, index_params=index_params)
        report = self.copy()
        self.assertEqual((dict(report.items), report.done, dict(report.skipped)),
                         ({"copied": 1}, True, {"not_ours": 2, "unknown_model": 1, "wrong_dims": 1}))
        self.assertEqual(self.held(), self.copied())

    def test_an_item_in_two_older_collections_is_copied_from_the_one_that_has_its_text(self):
        large = [replace(ONE, id=f"test/large-{n}", name=f"large-{n}", family="test/large") for n in (1, 2)]
        self.rag.registry = StaticRegistry([*SPECS, *large])
        for present in (0, 1):
            with self.subTest(present=present):
                self.older(spec=large[1 - present], chunks=("an earlier text",))
                self.older(spec=large[present])
                self.assertEqual(dict(self.copy().items), {"copied": 1, "has_vectors" if present == 0 else "not_the_items": 1})
                self.assertEqual({(entry["model"], entry["n"], entry["text"]) for entry in self.entries()},
                                 {(large[present].id, 0, "first words"), (large[present].id, 1, "second words")})
                self.vectors.delete(P1)
                self.stored.clear()

    def test_a_part_in_both_places_of_one_model_is_copied_once(self):
        name = self.older(kind="part")
        schema, index_params = engine_rows.lambda_collection(self.client, "part", DIMS, engine_rows.lambda_description("one", DIMS, "test"))
        self.client.create_collection(collection_name="parts_one", schema=schema, index_params=index_params)
        self.client.insert(collection_name="parts_one", data=[{**row, "note_value": "an earlier text"} for row in self.rows(name)])
        self.assertEqual(dict(self.copy().items), {"copied": 1, "has_vectors": 1})
        self.assertEqual(self.held(), self.copied(kind="part"))

    # --- saves and deletions beside it -----------------------------------------------------
    def once(self, name, act, *, before=True):
        """Runs `act` once, right before or right after the copy's next request of that name."""
        def hook(asked):
            if asked == name:
                self.hooked.then = self.hooked.after = lambda _: None
                act()

        if before:
            self.hooked.then = hook
        else:
            self.hooked.after = hook

    def delete_item(self):
        self.records.remove(P1, "memory", "a")
        self.vectors.delete(P1, "memory", keys=["a"])

    def edit_and_wait(self):
        self.record("a", "other words", version=2)
        self.rag.pending.upsert(PendingItem(P1, "memory", "a", 2, "batch"))

    def edit_and_embed(self):
        self.edit_and_wait()
        self.vectors.upsert(P1, "memory", ONE, [VectorRow("a", 0, vector(7), 2, "other words")])
        self.rag.pending.close(P1, "memory", "a", 2)

    def save_again(self):
        """The same text once more, in one chunk."""
        self.rag.pending.upsert(PendingItem(P1, "memory", "a", 1, "batch"))
        self.vectors.upsert(P1, "memory", ONE, [VectorRow("a", 0, vector(7), 1, "first words second words")])
        self.rag.pending.close(P1, "memory", "a", 1)

    def withdraw(self):
        """"Delete my indexed chats": the permission, then the vectors."""
        self.allowed = lambda partition, kind: False
        self.vectors.delete(P1)

    def delete_the_account(self):
        self.records._docs.clear()
        self.vectors.delete(P1)

    def test_what_happens_to_an_item_during_the_copy_wins(self):
        saved = [(P1, "memory", ONE.id, "a", 0, "")]
        for act, left in ((self.delete_item, []), (self.edit_and_wait, []), (self.edit_and_embed, saved), (self.save_again, saved),
                          (self.withdraw, []), (self.delete_the_account, [])):
            for before in (True, False):
                with self.subTest(act.__name__, before=before):
                    self.client.list_collections()
                    self.older()
                    self.once("insert", act, before=before)
                    self.copy()
                    self.assertEqual(self.held(), left)
                    self.vectors.delete(P1)
                    self.vectors.delete(P2)
                    self.stored.clear()
                    self.records._docs.clear()
                    self.rag.pending = MemoryPending()
                    self.allowed = lambda partition, kind: True

    def test_the_other_items_of_the_group_are_copied_all_the_same(self):
        self.older()
        self.older("b")
        self.once("insert", self.delete_item)
        self.assertEqual(dict(self.copy().items), {"copied": 1, "taken_back": 1})
        self.assertEqual(self.held(), self.copied("b"))

    def test_what_happens_after_the_copy_was_stopped_wins_too(self):
        saved = [(P1, "memory", ONE.id, "a", 0, "")]

        def edit_only():
            self.record("a", "other words", version=2)

        def stop():
            raise Killed()

        for act, left in ((self.delete_item, []), (edit_only, []), (self.edit_and_wait, []), (self.edit_and_embed, saved),
                          (self.save_again, saved), (self.withdraw, []), (self.delete_the_account, [])):
            with self.subTest(act.__name__):
                self.older()
                self.once("insert", stop, before=False)
                with self.assertRaises(Killed):
                    self.copy()
                self.assertEqual(self.held(), self.copied())
                act()
                self.copy()
                self.assertEqual(self.held(), left)
                self.vectors.delete(P1)
                self.stored.clear()
                self.records._docs.clear()
                self.rag.pending = MemoryPending()
                self.allowed = lambda partition, kind: True

    def test_a_permission_that_ended_while_the_copy_was_stopped_takes_back_what_it_left(self):
        """The entries that were written after the deletion had cleared them."""
        self.older()

        def withdraw_and_stop():
            self.allowed = lambda partition, kind: False
            raise Killed()

        self.once("insert", withdraw_and_stop, before=False)
        with self.assertRaises(Killed):
            self.copy()
        report = self.copy()
        self.assertEqual((self.held(), report.done), ([], False))
        self.allowed = lambda partition, kind: True
        self.assertTrue(self.copy().done)
        self.assertEqual(self.held(), self.copied())

    def test_a_permission_that_ends_while_a_group_is_written_leaves_the_group_to_be_copied(self):
        self.older()
        self.older("b")
        self.once("insert", lambda: setattr(self, "allowed", lambda partition, kind: False), before=False)
        report = self.copy()
        self.assertEqual((dict(report.items), report.done, self.held()), ({"not_allowed": 2}, False, []))
        self.assertFalse(self.copy().done)
        self.allowed = lambda partition, kind: True
        self.assertTrue(self.copy().done)
        self.assertEqual(self.held(), self.copied() + self.copied("b"))

    def test_what_was_deleted_never_comes_back(self):
        self.older()
        self.older("b")
        self.delete_item()
        self.assertEqual(dict(self.copy().items), {"copied": 1})
        self.vectors.delete(P1)
        self.stored.clear()
        self.assertEqual((self.copy().looked, self.held()), (0, []))

    # --- a full cluster, and one where another has our name ---------------------------------
    def test_a_full_cluster_holds_what_has_no_room_and_the_rest_is_copied(self):
        self.use(self.connect(3))
        self.rag.vectors = self.vectors
        self.older()
        self.older("w", spec=WIDE)
        self.vectors.ready(P1, ONE)
        report = self.copy()
        self.assertEqual((dict(report.items), report.done, report.code), ({"copied": 1}, False, "VectorStoreFull"))
        self.assertEqual(self.held(), self.copied())
        self.assertEqual(len(self.client.list_collections()), 3)
        # The owner makes room: this collection is all copied.
        self.client.drop_collection("memory_one")
        report = self.copy()
        self.assertEqual((dict(report.items), report.done, report.code), ({"copied": 1}, True, None))
        self.assertEqual((self.held(), self.held(WIDE)), (self.copied(), self.copied("w", spec=WIDE)))

    def test_a_collection_of_others_with_our_name_is_said_and_left_alone(self):
        self.older()
        self.older("w", spec=WIDE)
        schema, index_params = engine_rows.lambda_collection(self.client, "memory", DIMS, "mine")
        self.client.create_collection(collection_name="rag_vectors_4", schema=schema, index_params=index_params)
        report = self.copy()
        self.assertEqual((dict(report.items), report.done, report.code), ({"copied": 1}, False, "NameTaken"))
        self.assertEqual(self.rows("rag_vectors_4"), [])
        self.assertEqual(self.held(WIDE), self.copied("w", spec=WIDE))


@unittest.skipUnless(HAS_PYMILVUS, "pymilvus is not installed")
class CopyFakeTest(_Copy):
    def connect(self, collections=None):
        return FakeMilvus(collections)

    def test_a_copy_stopped_at_any_request_ends_as_one_that_was_not(self):
        def fill():
            self.use(FakeMilvus())
            self.rag.vectors = self.vectors
            self.stored.clear()
            for n in range(5):
                self.older(f"item-{n}")
            self.older("p", kind="part")

        with mock.patch.object(zilliz_copy, "GROUP_ROWS", 4):
            fill()
            asked = []
            self.hooked.then = asked.append
            self.copy()
            whole = self.held()
            self.assertEqual(len(whole), 12)
            for at in range(len(asked)):
                for where in ("then", "after"):
                    with self.subTest(at=at, where=where):
                        fill()
                        left = [at]

                        def stop(name):
                            left[0] -= 1
                            if left[0] < 0:
                                raise Killed()

                        setattr(self.hooked, where, stop)
                        with self.assertRaises(Killed):
                            self.copy()
                        setattr(self.hooked, where, lambda name: None)
                        self.assertTrue(self.copy().done)
                        self.assertEqual(self.held(), whole)

    def test_a_deletion_at_any_request_leaves_nothing(self):
        self.older()
        asked = []
        self.hooked.then = asked.append
        self.copy()
        for at in range(len(asked)):
            with self.subTest(at=at, name=asked[at]):
                self.use(FakeMilvus())
                self.rag.vectors = self.vectors
                self.stored.clear()
                self.older()
                left = [at]

                def delete(name):
                    left[0] -= 1
                    if left[0] < 0:
                        self.hooked.then = lambda name: None
                        self.delete_item()

                self.hooked.then = delete
                self.copy()
                self.assertEqual(self.held(), [])

    def test_a_deletion_of_which_the_copy_sees_only_the_half_leaves_nothing(self):
        """The deletion has cleared the older collection, and the new one before the copy wrote to it."""
        self.older()

        def half():
            self.records.remove(P1, "memory", "a")
            self.vectors.delete(P1, "memory", keys=["a"])

        real = self.records.load
        # The record store still answers with the item as it was: the older rows are gone, and that is enough.
        self.records.load = lambda *args, **kwargs: real(*args, **kwargs) or Doc(P1, "memory", "a", "first words second words")
        self.once("insert", half)
        self.assertEqual(dict(self.copy().items), {"taken_back": 1})
        self.assertEqual(self.held(), [])

    def test_a_failure_of_the_cluster_is_raised_and_the_copy_goes_on_after_it(self):
        self.older()

        def away():
            raise ConnectionError("no route")

        for name in ("list_collections", "insert", "query"):
            self.once(name, away)
            with self.assertRaises(ConnectionError):
                self.copy()
        self.assertTrue(self.copy().done)
        self.assertEqual(self.held(), self.copied())

    def test_a_collection_that_names_no_model_is_the_hosts_when_it_is_named_by_it(self):
        undescribed = replace(ONE, id=UNDESCRIBED, name="undescribed")
        self.rag.registry = StaticRegistry([*SPECS, undescribed])
        for name in ("undescribed", "another"):
            schema, index_params = engine_rows.lambda_collection(self.client, "memory", DIMS, "")
            self.client.create_collection(collection_name=f"memory_{name}", schema=schema, index_params=index_params)
        self.older(spec=undescribed)
        report = self.copy()
        self.assertEqual((dict(report.items), dict(report.skipped)), ({"copied": 1}, {"not_ours": 1}))
        self.assertEqual({entry["made_with"] for entry in self.entries()}, {""})

    def test_an_entry_says_how_the_older_collection_was_made(self):
        schema, index_params = engine_rows.collection(self.client, "memory", "one", DIMS)
        description = {**json.loads(schema.to_dict()["description"]), "model_type": "test"}
        schema, _ = engine_rows.lambda_collection(self.client, "memory", DIMS, json.dumps(description))
        self.client.create_collection(collection_name="memory_one", schema=schema, index_params=index_params)
        self.older()
        self.copy()
        info = self.vectors.describe("memory", ONE, partition=P1)
        self.assertEqual((info.revision, dict(info.chunk_params)), (None, {"chunker": "paragraph-pack/v1"}))

    def test_what_is_kept_names_the_group_before_it_is_written(self):
        self.older()
        self.hooked.then = lambda name: self.assertIn('"inHand": {"memory_one|memory": ["a"]}', self.kept[-1]) if name == "insert" else None
        self.copy()
        self.assertEqual(json.loads(self.kept[-1]), {"after": {}, "done": ["memory_one|memory"], "inHand": {}})


@unittest.skipUnless(HAS_PYMILVUS and database_on_milvus.URI, database_on_milvus.SKIP_REASON)
class CopyMilvusServerTest(_Copy):
    def connect(self, collections=None):
        database = database_on_milvus.MilvusDatabase(collections)
        self.addCleanup(database.close)
        return database.client


del _Copy


class CoversTest(unittest.TestCase):
    TEXT = "one two three four\n\nfive six"

    def test_chunks_that_are_the_whole_text(self):
        for chunks in ([self.TEXT], ["one two", "three four", "five six"], ["one two three", "two three four", "four five six"],
                       ["onetwothreefourfivesix"], ["one two three four", "", "five six"], ["one", "two three four five six"]):
            self.assertTrue(covers(self.TEXT, chunks), chunks)
        repeated = "ab ab ab ab"
        self.assertTrue(covers(repeated, ["ab ab", "ab ab"]))
        self.assertTrue(covers(repeated, ["ab ab ab", "ab ab ab"]))

    def test_chunks_that_are_not(self):
        for chunks in ([], [""], ["one two"], ["one two", "five six"], ["three four", "one two", "five six"], ["two three four five six"],
                       [self.TEXT + " seven"], ["one two three four", "five seven"], ["one two three four five"]):
            self.assertFalse(covers(self.TEXT, chunks), chunks)
        self.assertFalse(covers("ab ab ab ab", ["ab ab", "ab"]))


if __name__ == "__main__":
    unittest.main()
