"""A save that is made again, as a queue delivers an event again, and saves
while the vector store is away: what is there is not bought twice, and nothing
is bought that cannot be stored."""
import dataclasses
import itertools
import os
import tempfile
import unittest
from unittest import mock

from conformance.fake_milvus import FakeMilvus
from dynamo_queue_table import DynamoCase
from pipeline_case import KIND, LARGE, POLL, SMALL, Killed, ScheduleCase, kill, once

from encoding_library.adapters.dynamo_pending import DynamoJobs, DynamoPending
from encoding_library.adapters.memory import MemoryRecords
from encoding_library.adapters.sqlite_db import Database
from encoding_library.adapters.sqlite_pending import SqliteJobs, SqlitePending
from encoding_library.adapters.sqlite_vectors import SqliteVectors
from encoding_library.adapters.zilliz import ZillizVectors
from encoding_library.core import metrics
from encoding_library.core.config import MODE_BATCH, MODE_SYNC
from encoding_library.core.embed.protocol import EmbeddingError
from encoding_library.core.pipeline.ids import made_from
from encoding_library.core.pipeline.ingest import IngestReport
from encoding_library.core.pipeline.stores import STATE_PENDING, Hold, PendingItem
from encoding_library.core.types import Doc, EmbedTarget, VectorRow

# Kinds whose rows on a cluster record a version, and one whose rows do not.
KINDS = ("instruction", "memory")
TEXT = "alpha beta\n\ngamma delta"


class Cluster:
    """A vector store that can be away, and tells what it was asked."""

    def __init__(self, store):
        self.store, self.away, self.calls = store, None, []

    def __getattr__(self, name):
        method = getattr(self.store, name)

        def call(*args, **kwargs):
            self.calls.append(name)
            if self.away is not None:
                raise self.away
            return method(*args, **kwargs)

        return call


class RepeatsCase(ScheduleCase):
    def setUp(self):
        super().setUp()
        self.rag.vectors = self.cluster = Cluster(self.make_vectors())
        for kind in KINDS:
            self.rag.register_kind(kind)

    def afresh(self):
        self.doCleanups()
        self.setUp()

    def make_vectors(self):
        return self.vectors

    def errors(self, operation, code):
        return self.sink.total(metrics.ADAPTER_ERRORS, adapter="pipeline", operation=operation, code=code)

    def stored(self, kind, spec=SMALL):
        return self.cluster.store.count("A", spec, kind)

    def settled(self, kind, mode, text=TEXT, **fields):
        """The item saved and embedded, and what was paid until then forgotten."""
        self.ingest("n1", text, kind=kind, mode=mode, **fields)
        self.run_for(2)
        self.assertEqual((self.stored(kind), self.queue(), len(self.paid)), (2, {}, 1))
        self.paid.clear()
        self.cluster.calls.clear()


def every(test):
    """The test, over again for every kind and mode."""
    def run(self):
        for kind, mode in itertools.product(KINDS, (MODE_SYNC, MODE_BATCH)):
            with self.subTest(kind=kind, mode=mode):
                self.afresh()
                test(self, kind, mode)

    return run


class RepeatedSaveCases:
    @every
    def test_an_event_that_comes_again_buys_nothing(self, kind, mode):
        self.settled(kind, mode)
        for _ in range(4):
            self.assertEqual(self.ingest("n1", TEXT, kind=kind, mode=mode), IngestReport(chunks=2, unchanged=True))
            self.assertEqual(self.queue(), {})
            self.run_for(0.5)
        self.assertEqual((self.paid, self.stored(kind)), ([], 2))
        self.assertNotIn("upsert", self.cluster.calls)

    def test_a_first_save_asks_the_vector_store_for_rows_of_an_earlier_text_and_nothing_more(self):
        self.ingest("n1", TEXT, mode=MODE_SYNC, kind=KINDS[0])
        self.assertEqual(self.cluster.calls, ["upsert", "delete_outdated"])
        self.ingest("n1", TEXT + " new", 2, mode=MODE_BATCH, kind=KINDS[0])
        self.assertEqual(self.cluster.calls, ["upsert", "delete_outdated"])

    def test_what_would_make_other_vectors_is_embedded(self):
        def model(self):
            self.targets["A"] = EmbedTarget(LARGE.id, "key-a")

        def revision(self):
            self.rag.registry = type(self.rag.registry)([dataclasses.replace(SMALL, revision="r2")])

        def cutting(self):
            self.rag._chunker = lambda text, params, cut=self.rag._chunker: cut(text.replace("\n\n", " "), params)

        changes = {"a version": ({"version": 2}, None),
                   "a text of the same version": ({"text": "alpha beta\n\nepsilon"}, None),
                   "a scope": ({"scope": "team"}, None), "a parent": ({"parent": "p2"}, None), "the model": ({}, model),
                   "the model's revision": ({}, revision), "the cutting": ({}, cutting)}
        for name, (fields, act) in changes.items():
            for kind, mode in itertools.product(KINDS, (MODE_SYNC, MODE_BATCH)):
                with self.subTest(changed=name, kind=kind, mode=mode):
                    self.afresh()
                    self.settled(kind, mode)
                    if act is not None:
                        act(self)
                    report = self.ingest("n1", **{"text": TEXT, "kind": kind, "mode": mode, **fields})
                    self.assertFalse(report.unchanged)
                    self.run_for(2)
                    self.assertEqual((len(self.paid), self.queue()), (1, {}))
                    self.assertTrue(self.ingest("n1", **{"text": TEXT, "kind": kind, "mode": mode, **fields}).unchanged)

    @every
    def test_a_title_that_changed_without_a_version_is_shown_and_not_bought(self, kind, mode):
        self.settled(kind, mode, meta={"title": "Before"})
        self.assertTrue(self.ingest("n1", TEXT, kind=kind, mode=mode, meta={"title": "After"}).unchanged)
        self.assertEqual((self.paid, self.rag.text.chunks("A", kind, "n1")[0].meta["title"]), ([], "After"))

    def test_vectors_that_are_not_whole_or_say_nothing_are_no_reason_to_skip(self):
        for name, change in {"one is missing": lambda rows: rows[:1],
                             "without a mark, as a Lambda stores them": lambda rows: [
                                 dataclasses.replace(row, made_from="") for row in rows]}.items():
            for kind, mode in itertools.product(KINDS, (MODE_SYNC, MODE_BATCH)):
                with self.subTest(stored=name, kind=kind, mode=mode):
                    self.afresh()
                    self.settled(kind, mode)
                    chunks = self.rag.text.chunks("A", kind, "n1")
                    rows = [VectorRow("n1", c.ref.n, [1.0] * SMALL.dims, c.version, c.text, made_from=made_from(SMALL, chunks))
                            for c in chunks]
                    self.cluster.store.upsert("A", kind, SMALL, change(rows))
                    self.assertFalse(self.ingest("n1", TEXT, kind=kind, mode=mode).unchanged)
                    self.run_for(2)
                    self.assertEqual((len(self.paid), self.stored(kind)), (1, 2))

    @every
    def test_a_save_that_died_before_the_queue_had_it_is_completed(self, kind, mode):
        once(self.rag.pending, "upsert", kill)
        with self.assertRaises(Killed):
            self.ingest("n1", TEXT, kind=kind, mode=mode)
        self.assertEqual((self.queue(), self.rag.text.version("A", kind, "n1")), ({}, 1))
        self.assertFalse(self.ingest("n1", TEXT, kind=kind, mode=mode).unchanged)
        self.run_for(2)
        self.assertEqual((len(self.paid), self.stored(kind)), (1, 2))

    @every
    def test_what_is_queued_and_has_its_vectors_is_closed_and_not_bought(self, kind, mode):
        self.settled(kind, mode)
        self.rag.pending.upsert(PendingItem("A", kind, "n1", 1, mode))
        self.assertTrue(self.ingest("n1", TEXT, kind=kind, mode=mode).unchanged)
        self.assertEqual(self.queue(), {(mode, STATE_PENDING): 1})
        self.run_for(1)
        self.assertEqual((self.paid, self.queue(), self.stored(kind), self.job_ids()), ([], {}, 2, []))

    @every
    def test_a_new_models_vectors_are_queued_and_bought_once(self, kind, mode):
        self.settled(kind, mode)
        self.targets["A"] = target = EmbedTarget(LARGE.id, "key-a")
        self.assertEqual(self.rag.queue_missing("A", kind, target, mode=mode, now=self.clock()).queued, 1)
        self.run_for(2)
        self.assertEqual((len(self.paid), self.stored(kind, LARGE)), (1, 2))
        self.assertTrue(self.ingest("n1", TEXT, kind=kind, mode=mode).unchanged)

    @every
    def test_another_partitions_vectors_are_not_this_ones(self, kind, mode):
        self.settled(kind, mode)
        self.targets["B"] = self.targets["A"]
        self.assertFalse(self.ingest("n1", TEXT, kind=kind, mode=mode, partition="B").unchanged)
        self.run_for(2)
        self.assertEqual((len(self.paid), self.cluster.store.count("B", SMALL, kind)), (1, 2))


class MemoryRepeatedSaveTest(RepeatedSaveCases, RepeatsCase):
    pass


class ContextualRepeatedSaveTest(RepeatedSaveCases, RepeatsCase):
    contextual = True


class SqliteRepeatedSaveTest(RepeatedSaveCases, RepeatsCase):
    def make_vectors(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        db = Database(os.path.join(folder.name, "rag.db"))
        self.addCleanup(db.close)
        return SqliteVectors(db)


class ZillizRepeatedSaveTest(RepeatedSaveCases, RepeatsCase):
    def make_vectors(self):
        cluster = FakeMilvus()
        return ZillizVectors(lambda partition: cluster)


class RepeatedSaveTest(RepeatsCase):
    def test_a_record_that_is_gone_takes_its_vectors_with_it(self):
        self.rag.records = self.records = MemoryRecords()
        self.settled(KIND, MODE_SYNC)
        self.records.remove("A", KIND, "n1")
        report = self.rag.ingest(Doc("A", KIND, "n1", TEXT, 1), target=self.targets["A"], mode=MODE_SYNC, now=self.clock())
        self.assertEqual((report.deleted, self.stored(KIND), self.rag.text.version("A", KIND, "n1")), (True, 0, None))

    def test_a_record_that_goes_while_the_vectors_are_looked_at_takes_them_with_it(self):
        self.rag.records = self.records = MemoryRecords()
        self.settled(KIND, MODE_SYNC)
        once(self.vectors, "holds", lambda: self.records.remove("A", KIND, "n1"))
        report = self.ingest("n1", TEXT, mode=MODE_SYNC)
        self.assertEqual((report.deleted, self.stored(KIND), self.rag.text.version("A", KIND, "n1")), (True, 0, None))

    def test_who_may_not_be_embedded_is_not_asked_for(self):
        def unknown(partition, kind):
            raise OSError("closed")

        for may_embed in (lambda partition, kind: False, unknown):
            self.afresh()
            self.settled(KIND, MODE_SYNC)
            self.rag.may_embed = may_embed
            report = self.ingest("n1", TEXT, mode=MODE_SYNC)
            self.assertEqual((report.not_allowed, report.queued), (may_embed is not unknown, may_embed is unknown))
            self.assertNotIn("holds", self.cluster.calls)

    def test_the_vectors_say_the_version_they_were_made_from(self):
        """A new version with the same text, whose save died before the queue had it."""
        self.settled(KINDS[0], MODE_SYNC)
        once(self.rag.pending, "upsert", kill)
        with self.assertRaises(Killed):
            self.ingest("n1", TEXT, 2, kind=KINDS[0], mode=MODE_SYNC)
        self.assertTrue(self.ingest("n1", TEXT, 2, kind=KINDS[0], mode=MODE_SYNC).embedded)
        self.assertEqual(self.vectors.versions("A", SMALL, KINDS[0], ["n1"]), {"n1": 2})

    def test_a_vector_store_that_cannot_tell_is_away(self):
        for mode in (MODE_SYNC, MODE_BATCH):
            with self.subTest(mode=mode):
                self.afresh()
                self.settled(KIND, mode)
                self.cluster.away = OSError("closed")
                for _ in range(3):
                    self.assertEqual(self.ingest("n1", TEXT, mode=mode), IngestReport(chunks=2, queued=True))
                self.assertEqual((self.cluster.calls, self.paid), (["holds"], []))
                self.assertEqual((self.errors("is_embedded", "OSError"), self.rag.pending.held("A").waits), (1, 1))

    def test_a_question_cut_by_the_hosts_own_limit_holds_nothing_back(self):
        self.settled(KIND, MODE_SYNC)
        self.cluster.away = TimeoutError("no time left")
        with self.rag.until(self.clock() + 0.5, now=self.clock()):
            self.assertTrue(self.ingest("n1", TEXT, mode=MODE_BATCH).queued)
        self.assertEqual(self.cluster.calls, ["holds"])
        self.assertIsNone(self.rag.pending.held("A"))


class QueuedWithVectorsCases:
    """Rows whose items have their vectors already: a save could not tell, and the worker finds out before it buys."""
    ITEMS = 5

    def many(self, kind, mode):
        for n in range(self.ITEMS):
            self.ingest(f"n{n}", TEXT, kind=kind, mode=mode)
        self.run_for(1.5)
        self.assertEqual((self.stored(kind), self.queue()), (2 * self.ITEMS, {}))
        self.paid.clear()
        self.cluster.calls.clear()

    def queued_again(self, kind, mode, keys=("n1",)):
        for key in keys:
            self.rag.pending.upsert(PendingItem("A", kind, key, 1, mode, queued_at=self.clock()))

    def work(self, mode):
        return self.sweep() if mode == MODE_BATCH else self.embed_pending()

    @every
    def test_one_lookup_that_fails_costs_no_item_a_second_embedding(self, kind, mode):
        self.many(kind, mode)
        self.cluster.away = OSError("closed")
        self.assertTrue(self.ingest("n0", TEXT, kind=kind, mode=mode).queued)
        self.cluster.away = None
        for n in range(1, self.ITEMS):
            self.assertTrue(self.ingest(f"n{n}", TEXT, kind=kind, mode=mode).queued, "the hold answers for the store")
        self.assertEqual(self.cluster.calls, ["holds"])
        self.run_for(2)
        self.assertEqual((self.paid, self.queue(), self.stored(kind)), ([], {}, 2 * self.ITEMS))

    @every
    def test_nothing_is_bought_while_the_store_gives_no_answer(self, kind, mode):
        self.ingest("n0", TEXT, kind=kind, mode=MODE_BATCH)
        self.rag.pending.put_back(self.every_row()[0], attempts=0, retry_at=0.0, mode=mode)
        self.cluster.away = OSError("closed")
        self.assertEqual(self.work(mode).waiting, 1)
        self.assertEqual((self.paid, self.cluster.calls, self.rag.pending.held("A").code), ([], ["ready"], "OSError"))
        self.cluster.away = None
        self.run_for(2)
        self.assertEqual((len(self.paid), self.queue(), self.stored(kind)), (1, {}, 2))

    @every
    def test_vectors_that_are_found_end_a_hold_that_the_store_caused_and_no_other(self, kind, mode):
        for code, left in (("OSError", None), ("unavailable", 7)):
            with self.subTest(code=code):
                self.afresh()
                self.settled(kind, mode)
                self.queued_again(kind, mode)
                self.rag.pending.hold("A", Hold(self.clock() - 1, waits=7, code=code))
                self.assertEqual(self.work(mode).dropped, 1)
                hold = self.rag.pending.held("A")
                self.assertEqual((self.queue(), hold and hold.waits), ({}, left))

    @every
    def test_a_store_that_only_answers_does_not_end_its_hold(self, kind, mode):
        """What is bought next may be refused again, and each try is paid for."""
        self.ingest("n1", TEXT, kind=kind, mode=MODE_BATCH)
        self.rag.pending.put_back(self.every_row()[0], attempts=0, retry_at=0.0, mode=mode)
        self.rag.pending.hold("A", Hold(self.clock() - 1, waits=7, code="OSError"))
        self.cluster.upsert = mock.Mock(side_effect=OSError("read only"))
        self.work(mode)
        self.assertEqual(self.rag.pending.held("A").waits, 7 if mode == MODE_BATCH else 8)

    @every
    def test_the_store_is_asked_once_for_a_page_and_then_about_what_it_names(self, kind, mode):
        self.many(kind, mode)
        self.queued_again(kind, mode, [f"n{n}" for n in range(self.ITEMS)])
        self.ingest("new", TEXT, kind=kind, mode=MODE_BATCH)
        if mode == MODE_SYNC:
            self.rag.pending.put_back(self.rag.pending.get("A", kind, "new"), attempts=0, retry_at=0.0, mode=mode)
        report = self.work(mode)
        self.assertEqual((report.dropped, len(self.paid)), (self.ITEMS, 1))
        stored = ["delete_outdated"] if mode == MODE_SYNC else []
        self.assertEqual([call for call in self.cluster.calls if call != "upsert"],
                         ["ready", "versions"] + ["holds"] * self.ITEMS + stored)
        self.assertEqual(sum(self.queue().values()), 1 if mode == MODE_BATCH else 0)

    @every
    def test_a_text_that_changed_under_its_version_is_bought(self, kind, mode):
        for moment in ("before the page", "while it is looked at"):
            with self.subTest(moment=moment):
                self.afresh()
                self.settled(kind, mode)
                self.queued_again(kind, mode)

                def change():
                    self.rag.text.put(Doc("A", kind, "n1", "epsilon\n\nzeta", 1), self.rag.chunk("epsilon\n\nzeta"))

                if moment == "before the page":
                    change()
                else:
                    once(self.rag.pending, "settle", change)
                self.run_for(2)
                self.assertEqual(([texts for *_, texts in self.paid], self.queue()), ([("epsilon", "zeta")], {}))
                self.assertTrue(self.ingest("n1", "epsilon\n\nzeta", kind=kind, mode=mode).unchanged)

    @every
    def test_vectors_that_are_withdrawn_meanwhile_are_made_when_they_are_allowed_again(self, kind, mode):
        """The row is another one by then, and waits for vectors of its own."""
        self.settled(kind, mode)
        self.queued_again(kind, mode)

        def withdrawn():
            self.clock.advance(1)
            self.rag.delete_vectors("A", kind)
            self.queued_again(kind, mode)

        once(self.rag.pending, "settle", withdrawn)
        self.run_for(2)
        self.assertEqual((len(self.paid), self.queue(), self.stored(kind)), (1, {}, 2))

    @every
    def test_an_item_that_is_gone_takes_its_vectors_with_it(self, kind, mode):
        self.rag.records = self.records = MemoryRecords()
        self.settled(kind, mode)
        self.queued_again(kind, mode)
        self.records.remove("A", kind, "n1")
        self.run_for(1)
        self.assertEqual((self.paid, self.queue(), self.stored(kind), self.rag.text.version("A", kind, "n1")), ([], {}, 0, None))

    @every
    def test_a_model_that_is_chosen_meanwhile_gets_its_vectors(self, kind, mode):
        """`queue_missing` comes by while the row is still there, and changes nothing."""
        self.settled(kind, mode)
        self.queued_again(kind, mode)

        def choose():
            self.targets["A"] = target = EmbedTarget(LARGE.id, "key-a")
            self.rag.queue_missing("A", kind, target, mode=mode, now=self.clock())

        once(self.rag.pending, "settle", choose)
        self.run_for(2)
        self.assertEqual((len(self.paid), self.queue(), self.stored(kind, LARGE)), (1, {}, 2))


class MemoryQueuedWithVectorsTest(QueuedWithVectorsCases, RepeatsCase):
    pass


class ContextualQueuedWithVectorsTest(QueuedWithVectorsCases, RepeatsCase):
    contextual = True


class SqliteQueuedWithVectorsTest(QueuedWithVectorsCases, RepeatsCase):
    def make_stores(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        db = Database(os.path.join(folder.name, "queue.db"))
        self.addCleanup(db.close)
        return SqlitePending(db, clock=self.clock), SqliteJobs(db)


class DynamoQueuedWithVectorsTest(QueuedWithVectorsCases, DynamoCase, RepeatsCase):
    def make_stores(self):
        name = self.table()
        return DynamoPending(name, client=self.client, clock=self.clock), DynamoJobs(name, client=self.client)


class StoreAwayTest(RepeatsCase):
    """The vector store takes nothing, and saves come in."""

    def setUp(self):
        super().setUp()
        self.cluster.away = OSError("closed")

    def save(self, key="n1", **fields):
        return self.ingest(key, "alpha", mode=MODE_SYNC, **fields)

    def test_an_event_delivered_five_times_is_bought_once(self):
        for _ in range(5):
            self.assertEqual(self.save(), IngestReport(chunks=1, queued=True))
            self.clock.advance(30)
        self.assertEqual((len(self.paid), self.cluster.calls, self.keyword("alpha")), (1, ["upsert"], ["n1"]))
        self.assertEqual({(row.key, row.attempts) for row in self.every_row()}, {("n1", 0)})
        self.assertEqual((self.errors("ingest", "OSError"), self.errors("ingest", "on_hold"), self.errors("hold", "OSError")),
                         (1, 4, 1))

    def test_a_failure_of_its_driver_is_the_stores_too(self):
        self.cluster.away = type("_InactiveRpcError", (Exception,), {})()
        for _ in range(3):
            self.save()
        self.assertEqual((len(self.paid), self.cluster.calls), (1, ["upsert"]))

    def test_other_items_of_the_partition_wait_and_nobody_elses(self):
        self.save()
        for n in range(2, 6):
            self.assertTrue(self.save(f"n{n}").queued)
        self.assertEqual((len(self.paid), self.cluster.calls), (1, ["upsert"]))
        self.cluster.away, self.targets["B"] = None, self.targets["A"]
        self.assertTrue(self.save("n1", partition="B").embedded)
        self.assertEqual(self.queue(), {(MODE_SYNC, STATE_PENDING): 5})

    def test_after_the_hold_something_free_is_asked_before_anything_is_bought(self):
        self.save()
        for waits in (2, 3):
            self.clock.at = self.rag.pending.held("A").until
            self.assertTrue(self.save("n2").queued)
            hold = self.rag.pending.held("A")
            self.assertEqual((hold.waits, hold.until > self.clock(), len(self.paid)), (waits, True, 1))
        self.assertEqual(set(self.cluster.calls), {"upsert", "ready", "holds"})

    def test_a_save_that_is_stored_ends_the_hold(self):
        self.save()
        self.clock.at = self.rag.pending.held("A").until
        self.cluster.away = None
        self.assertTrue(self.save("n2").embedded)
        self.assertIsNone(self.rag.pending.held("A"))
        self.assertTrue(self.save("n3").embedded)
        self.assertEqual(self.embed_pending().items, 1)
        self.assertEqual((self.stored(KIND), self.queue()), (3, {}))

    def test_the_worker_stores_what_the_saves_left(self):
        for n in range(3):
            self.save(f"n{n}")
        self.run_for(1)
        self.assertEqual(len(self.paid), 1)
        self.cluster.away = None
        self.run_for(13)
        self.assertEqual((self.stored(KIND), self.queue(), self.rag.pending.held("A")), (3, {}, None))

    def test_a_hold_for_the_vendor_buys_nothing_either(self):
        self.cluster.away = None
        self.rag.pending.hold("A", Hold(self.clock() + POLL, 1, "rate_limited"))
        self.assertTrue(self.save().queued)
        self.assertEqual((self.paid, self.cluster.calls), ([], []))
        self.clock.advance(POLL)
        self.assertTrue(self.save("n2").embedded)

    def test_a_vendor_that_refuses_one_save_holds_nothing_back(self):
        self.cluster.away = None
        real = self.vendor.embed

        def refuse(*args, **kwargs):
            self.vendor.embed = real
            raise EmbeddingError("rate_limited", retriable=True)

        self.vendor.embed = refuse
        self.assertTrue(self.save().queued)
        self.assertIsNone(self.rag.pending.held("A"))

    def test_an_item_that_is_not_queued_any_more_raises(self):
        def gone(*args, **kwargs):
            self.rag.pending.cancel("A", KIND, "n1")
            raise OSError("closed")

        self.cluster.away = None
        self.vectors.upsert = gone
        with self.assertRaises(OSError):
            self.save()
        self.assertIsNone(self.rag.pending.held("A"))

    def test_a_queue_that_cannot_tell_raises(self):
        once(self.vectors, "upsert", self.queue_goes_away)
        self.cluster.away = None
        with self.assertRaises(OSError):
            self.save()

    def queue_goes_away(self):
        def away(*args, **kwargs):
            raise ConnectionError("closed")

        self.rag.pending.get = away
        raise OSError("closed")

    def test_a_hold_that_cannot_be_kept_costs_no_save(self):
        def away(*args, **kwargs):
            raise ConnectionError("closed")

        self.rag.pending.hold = away
        self.assertTrue(self.save().queued)
        self.cluster.away, self.rag.pending.held = None, away
        self.assertTrue(self.save("n2").embedded)


if __name__ == "__main__":
    unittest.main()
