"""A save that is late, repeated, too large, or beside a deletion: what was
deleted does not come back, and no queue row is left without its text."""
import itertools
import random
import threading
import unittest

import records_fixtures as fx
from pipeline_case import SMALL, PipelineCase, once

from encoding_library.core import metrics
from encoding_library.core.config import MODE_BATCH, MODE_SYNC, RagConfig
from encoding_library.core.pipeline.ingest import DocumentTooLarge, IngestReport
from encoding_library.core.pipeline.stores import PendingItem
from encoding_library.core.types import Chunk, Doc, VectorRow

GONE = IngestReport(deleted=True)


class SaveCase(PipelineCase):
    def doc(self, key="n1", text="alpha beta", version=1, **fields):
        return Doc("A", "memory", key, text, version, **fields)

    def save(self, doc=None, mode=MODE_BATCH):
        return self.rag.ingest(doc or self.doc(), target=self.targets["A"], mode=mode, now=self.clock())

    def assert_nothing_left(self):
        self.assertEqual(self.keyword("alpha"), [])
        self.assertEqual(self.queue(), {})
        self.assertEqual(self.vector_count(), 0)


class DeletedItemsTest(SaveCase):
    with_records = True

    def test_a_late_or_repeated_save_does_not_bring_a_deleted_item_back(self):
        for mode in (MODE_BATCH, MODE_SYNC):
            with self.subTest(mode=mode):
                self.records.put(self.doc())
                self.save(mode=mode)
                self.records.remove("A", "memory", "n1")
                self.rag.delete("A", "memory", "n1")
                calls = len(self.vendor.calls)
                self.assertEqual(self.save(mode=mode), GONE)
                self.assert_nothing_left()
                self.assertEqual(len(self.vendor.calls), calls)
        self.sweep()
        self.assertEqual(self.batch.submitted, [])

    def test_a_save_that_comes_before_the_hosts_delete_call_removes_what_is_there(self):
        self.records.put(self.doc())
        self.save(mode=MODE_SYNC)
        self.assertEqual(self.vector_count(), 1)
        self.records.remove("A", "memory", "n1")
        self.assertEqual(self.save(self.doc(version=2)), GONE)
        self.assert_nothing_left()

    def test_a_deletion_at_any_moment_of_a_save_wins(self):
        moments = [(target, name, before) for target, names in (
            (self.rag.text, ("put", "version", "chunks")), (self.rag.pending, ("upsert",)), (self.vendor, ("embed",)),
            (self.vectors, ("upsert",)), (self.rag.pending, ("settle",))) for name in names for before in (True, False)]

        def deleted():
            self.records.remove("A", "memory", "n1")
            self.rag.delete("A", "memory", "n1")

        reached = 0
        for (target, name, before), mode in itertools.product(moments, (MODE_BATCH, MODE_SYNC)):
            with self.subTest(during=name, before=before, mode=mode):
                self.records.put(self.doc())
                once(target, name, deleted, before=before)
                report = self.save(mode=mode)
                if self.records.exists("A", "memory", "n1"):
                    # This mode never comes to that call.
                    vars(target).pop(name, None)
                    deleted()
                    continue
                reached += 1
                self.assertFalse(report.queued or report.embedded and (name, before) != ("settle", False))
                self.assert_nothing_left()
        self.assertGreater(reached, 12)

    def test_the_record_is_asked_about_under_its_parent(self):
        asked = []
        exists = self.records.exists
        self.records.exists = lambda *item, **how: asked.append((item, how)) or exists(*item, **how)
        doc = self.doc(parent="conversation-1")
        self.records.put(doc)
        self.assertTrue(self.save(doc).queued)
        self.assertEqual(asked, [(("A", "memory", "n1"), {"parent": "conversation-1"})] * 2)

    def test_a_record_store_that_does_not_answer_deletes_nothing_and_the_save_can_be_repeated(self):
        self.records.put(self.doc())
        self.save(mode=MODE_SYNC)
        self.records.put(self.doc(text="gamma", version=2))

        def away(*_, **__):
            raise ConnectionError("down")

        for calls_before in (0, 1):
            with self.subTest(calls_before=calls_before):
                exists, answers = self.records.exists, []

                def asked(*item, **how):
                    answers.append(item)
                    return away() if len(answers) > calls_before else exists(*item, **how)

                self.records.exists = asked
                with self.assertRaises(ConnectionError):
                    self.save(self.doc(text="gamma", version=2))
                self.records.exists = exists
                self.assertEqual(self.vector_count(), 1)
        self.assertTrue(self.save(self.doc(text="gamma", version=2)).queued)
        self.assertEqual(self.keyword("gamma"), ["n1"])

    def test_an_item_without_a_target_is_asked_about_too(self):
        self.targets.clear()
        self.assertEqual(self.rag.ingest(self.doc()), GONE)
        self.records.put(self.doc())
        once(self.rag.text, "put", lambda: self.records.remove("A", "memory", "n1"))
        self.assertEqual(self.rag.ingest(self.doc()), GONE)
        self.assertEqual(self.keyword("alpha"), [])


class UnknownToTheRecordStoreTest(SaveCase):
    """What a record store cannot know is no reason to delete an item."""

    def setUp(self):
        super().setUp()
        self.sandbox = fx.SqliteSandbox()
        self.addCleanup(self.sandbox.close)

    def test_a_save_of_a_kind_the_record_store_does_not_serve_keeps_it(self):
        self.rag = self.make_rag(records=self.sandbox.records(passthrough_kinds=["email"]))
        for kind, mode in itertools.product(("email", "unheard"), (MODE_BATCH, MODE_SYNC)):
            with self.subTest(kind=kind, mode=mode):
                self.rag.register_kind(kind)
                self.assertFalse(self.save(Doc("A", kind, mode, "alpha beta", 1), mode=mode).deleted)
                self.sweep()
                for job_id in self.job_ids():
                    self.batch.complete(job_id)
                self.poll()
                self.assertEqual((self.rag.text.version("A", kind, mode), self.queue()), (1, {}))
                self.assertEqual(self.rag.vectors.versions("A", SMALL, kind, [mode]), {mode: 1})

    def test_a_save_under_another_parent_than_the_records_keeps_the_item(self):
        self.rag = self.make_rag(records=self.sandbox.records())
        self.sandbox.put("memory", fx.memory_row("A", "MEM#1", "alpha beta"))
        self.sandbox.put("conversation", fx.conversation_row("A", "C1"))
        self.sandbox.put("message", fx.message_row("A", "C1", "M1", "assistant", "alpha beta, said at some length"))
        for (kind, key), mode in itertools.product((("memory", "MEM#1"), ("conversation", "M1")), (MODE_BATCH, MODE_SYNC)):
            with self.subTest(kind=kind, mode=mode):
                self.rag.register_kind(kind)
                self.assertFalse(self.save(Doc("A", kind, key, "alpha beta", 1, parent="elsewhere"), mode).deleted)
                self.assertEqual(self.rag.text.count("A", kind), 1)


class Interleaved:
    """Two calls run one store call at a time, in a given order."""

    def __init__(self, stores):
        self._turns = {}
        self._real = [(store, name, getattr(store, name)) for store, names in stores for name in names]
        for store, name, real in self._real:
            setattr(store, name, self._step(real))

    def _step(self, real):
        def call(*args, **kwargs):
            turn = self._turns.get(threading.current_thread())
            if turn is not None:
                turn["asks"].release()
                turn["go"].acquire()
            return real(*args, **kwargs)
        return call

    def restore(self):
        for store, name, _ in self._real:
            delattr(store, name)

    def run(self, order, *calls):
        """Gives each step to the call `order` names; what is left over then runs in turn. The steps each took."""
        threads, taken = [], [0] * len(calls)
        for call in calls:
            turn = {"asks": threading.Semaphore(0), "go": threading.Semaphore(0), "ended": False}

            def body(call=call, turn=turn):
                try:
                    call()
                finally:
                    turn["ended"] = True
                    turn["asks"].release()

            thread = threading.Thread(target=body)
            self._turns[thread] = turn
            threads.append((thread, turn))
        for thread, turn in threads:
            thread.start()
            turn["asks"].acquire()
        for n in itertools.chain(order, *([m] * 100 for m in range(len(calls)))):
            thread, turn = threads[n]
            if not turn["ended"]:
                taken[n] += 1
                turn["go"].release()
                turn["asks"].acquire()
        for thread, _ in threads:
            thread.join()
        self._turns.clear()
        return taken


def in_turns(steps):
    """Every order in which two calls of so many steps take two turns each, and a sample of those with more."""
    drawn = random.Random(1)
    for _ in range(600):
        yield tuple(n % 2 for n in range(drawn.randint(5, 9)) for _ in range(drawn.randint(1, 6)))
    for first in (0, 1):
        other = 1 - first
        for a in range(1, steps[first]):
            for b in range(1, steps[other]):
                for c in range(1, steps[first] - a + 1):
                    yield (first,) * a + (other,) * b + (first,) * c + (other,) * steps[other]


class EveryOrderCase(SaveCase):
    def every_order(self, save, remove, check, before=lambda: None, orders=tuple(itertools.product((0, 1), repeat=9))):
        stores = [(self.rag.text, ("put", "version", "chunks", "items", "remove", "remove_partition")),
                  (self.rag.pending, ("upsert", "get", "put_back", "close", "settle", "cancel", "cancel_partition")),
                  (self.vectors, ("upsert", "delete"))]
        if self.records is not None:
            stores.append((self.records, ("put", "exists", "load")))
        steps = Interleaved(stores)
        most = [0, 0]
        try:
            for order in orders:
                before()
                taken = steps.run(order, save, remove)
                most = [max(a, b) for a, b in zip(most, taken)]
                check("".join(map(str, order)))
                self.rag.delete_partition("A")
        finally:
            steps.restore()
        self.assertGreaterEqual(min(most), 3)


class BesideADeletionTest(EveryOrderCase):
    """No record store says that the item is gone: only the stores' own state is left to tell."""

    def queue_only(self, text):
        """An item in the text index and in the queue of the synchronous worker."""
        self.rag.text.put(self.doc(text=text), [Chunk(0, text)])
        self.rag.pending.upsert(PendingItem("A", "memory", "n1", 1, MODE_SYNC, queued_at=self.clock()))

    def check(self, order):
        if not self.keyword("alpha"):
            self.assertEqual((self.queue(), self.vector_count()), ({}, 0), f"the calls' steps came in the order {order}")

    def test_a_deletion_of_the_partition_leaves_no_row_without_its_text(self):
        self.every_order(self.save, lambda: self.rag.delete_partition("A"), self.check)

    def test_a_deletion_of_the_item_leaves_no_row_without_its_text(self):
        self.every_order(self.save, lambda: self.rag.delete("A", "memory", "n1"), self.check)

    def test_nor_beside_a_save_that_embeds(self):
        self.every_order(lambda: self.save(mode=MODE_SYNC), lambda: self.rag.delete_partition("A"), self.check)

    def test_nor_beside_the_worker(self):
        for remove in (lambda: self.rag.delete_partition("A"), lambda: self.rag.delete("A", "memory", "n1"),
                       lambda: self.save(self.doc(text="alpha gamma", version=2))):
            self.every_order(self.embed_pending, remove, self.check, before=lambda: self.queue_only("alpha beta"))

    def test_nor_beside_queueing_what_has_no_vectors(self):
        def queue_missing():
            self.rag.queue_missing("A", "memory", self.targets["A"])

        def written():
            self.rag.text.put(self.doc(), [Chunk(0, "alpha beta")])

        self.every_order(queue_missing, lambda: self.rag.delete_partition("A"), self.check, before=written)


class SavedAgainTest(SaveCase):
    """An item found without a text, or without its record, is saved again right before its row is closed: the row it
    was to wait in is the one that goes."""
    with_records = True

    def embedded_in_the_end(self):
        for _ in range(2):
            self.sweep()
            for job_id in self.job_ids():
                self.batch.complete(job_id)
            self.poll()
        self.assertEqual((self.vectors.versions("A", SMALL, "memory", ["n1"]), self.queue()), ({"n1": 1}, {}))

    def test_it_is_queued(self):
        def save():
            self.records.put(self.doc())
            self.save()

        def text_goes():
            self.rag.text.remove("A", "memory", "n1")

        def queue_missing():
            self.rag.queue_missing("A", "memory", self.targets["A"])

        for name, call, before in (
                ("a save", save, lambda: once(self.rag.pending, "upsert", text_goes, before=False)),
                ("queueing what is missing", queue_missing,
                 lambda: (save(), self.rag.pending.cancel("A", "memory", "n1"),
                          once(self.rag.pending, "upsert", text_goes, before=False))),
                ("a worker that finds no text", self.sweep, lambda: (save(), text_goes())),
                ("a worker that finds no record", self.sweep,
                 lambda: (save(), self.records.remove("A", "memory", "n1")))):
            with self.subTest(name):
                self.setUp()
                before()
                closing = []
                once(self.rag.pending, "close", lambda: (closing.append(name), save()))
                call()
                self.assertEqual(closing, [name])
                self.embedded_in_the_end()


class LaterRowTest(SaveCase):
    def test_a_later_row_than_the_text_that_was_embedded_waits_on(self):
        """It came while the vendor was asked: another process has a later text on its way."""
        for calls in ((self.vendor, "embed"), (self.vectors, "upsert")):
            with self.subTest(during=calls[1]):
                once(*calls, lambda: self.rag.pending.upsert(PendingItem("A", "memory", "n1", 2, MODE_SYNC, queued_at=1.0)))
                self.save(mode=MODE_SYNC)
                self.assertEqual(self.rag.pending.get("A", "memory", "n1").version, 2)
                self.rag.delete("A", "memory", "n1")


class BesideTheSecondPassTest(EveryOrderCase):
    """An item with leftovers is saved again while the second pass of its deletion comes to it."""

    def test_an_item_saved_again_has_its_text_and_its_vectors_in_the_end(self):
        def left():
            if self.records is not None:
                self.records.remove("A", "memory", "n1")
            self.vectors.upsert("A", "memory", SMALL, [VectorRow("n1", n, [1.0] * SMALL.dims, version=1) for n in range(3)])

        def check(order):
            self.sweep()
            for job_id in self.job_ids():
                self.batch.complete(job_id)
            self.poll()
            self.embed_pending()
            self.assertEqual((self.rag.text.version("A", "memory", "n1"), self.vector_count(), self.queue()), (2, 1, {}), order)
            self.assertEqual(self.vectors.versions("A", SMALL, "memory", ["n1"]), {"n1": 2}, order)

        # What a process has queued is told from what another has by when that was.
        def save(mode):
            doc = self.doc(text="alpha again", version=2)
            if self.records is not None:
                self.records.put(doc)
            self.save(doc, mode)

        for mode, asked in itertools.product((MODE_SYNC, MODE_BATCH), ({"key": "n1"}, {"after": "vectors:"})):
            with self.subTest(mode=mode, asked=asked):
                self.setUp()
                self.every_order(lambda: save(mode), lambda: self.rag.remove_leftovers(
                    "A", "memory", target=self.targets["A"], now=self.clock() + 0.001, **asked), check, before=left,
                    orders=in_turns((14, 12)))


class BesideTheSecondPassWithRecordsTest(BesideTheSecondPassTest):
    with_records = True


class DocumentSizeTest(SaveCase):
    def test_a_document_over_the_limit_is_refused_with_a_code_and_changes_nothing(self):
        self.rag = self.make_rag(config=RagConfig(max_document_chars=20))
        self.save(mode=MODE_SYNC)
        for mode in (MODE_BATCH, MODE_SYNC):
            with self.subTest(mode=mode), self.assertRaises(DocumentTooLarge) as raised:
                self.save(self.doc(text="x" * 21, version=2), mode)
            self.assertEqual((raised.exception.code, str(raised.exception)), ("document_too_large", "document_too_large"))
        self.assertEqual(self.sink.total(metrics.ADAPTER_ERRORS, adapter="pipeline", operation="ingest",
                                         code="document_too_large"), 2)
        self.assertEqual((self.keyword("alpha"), self.queue(), self.vector_count()), (["n1"], {}, 1))
        self.assertEqual(self.semantic("alpha", spec=SMALL), ["n1"])

    def test_a_document_at_the_limit_is_saved(self):
        self.rag = self.make_rag(config=RagConfig(max_document_chars=20))
        self.assertTrue(self.save(self.doc(text="x" * 20)).queued)


if __name__ == "__main__":
    unittest.main()
