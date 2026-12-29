"""A customer whose model the registry does not have, or cannot tell now: the
words are found at once, nothing is bought or given up, and the vectors come
once the model is known."""
import dataclasses
import unittest

from pipeline_case import HOUR, KIND, LARGE, POLL, SMALL, ScheduleCase

from encoding_library.core import metrics
from encoding_library.core.config import MODE_BATCH, MODE_SYNC
from encoding_library.core.pipeline.ingest import IngestReport
from encoding_library.core.pipeline.stores import STATE_PENDING, STATE_SUBMITTED, Hold
from encoding_library.core.registry import ChunkParams
from encoding_library.core.types import EmbedTarget

LATER = dataclasses.replace(SMALL, id="hash/later", name="later")
CODE = "unknown_model"


class UnknownModelTest(ScheduleCase):
    def setUp(self):
        super().setUp()
        self.targets["A"] = EmbedTarget(LATER.id, "key-a")

    def known(self):
        self.rag.registry.add(LATER)

    def forgotten(self):
        self.rag.registry = type(self.rag.registry)(self.specs)

    def errors(self, operation):
        return self.sink.total(metrics.ADAPTER_ERRORS, adapter="pipeline", operation=operation, code=CODE)

    def test_a_save_costs_no_words_and_waits_with_its_partition(self):
        for mode in (MODE_SYNC, MODE_BATCH):
            with self.subTest(mode=mode):
                self.setUp()
                report = self.ingest("n1", "alpha beta", mode=mode)
                self.assertEqual(report, IngestReport(chunks=1, queued=True))
                self.assertEqual((self.keyword("alpha"), self.chunked_with), (["n1"], [ChunkParams()]))
                self.assertEqual((self.queue(), self.paid), ({(mode, STATE_PENDING): 1}, []))
                hold = self.rag.pending.held("A")
                self.assertEqual((hold.code, hold.until), (CODE, self.clock() + POLL))
                self.ingest("n2", "gamma", mode=mode)
                self.assertEqual((self.errors("ingest"), self.errors("hold")), (2, 1))
                self.assertEqual((self.sweep().passed_over, self.embed_pending().passed_over),
                                 (int(mode == MODE_BATCH), int(mode == MODE_SYNC)))

    def test_it_is_embedded_as_it_was_to_be_once_the_model_is_known(self):
        self.ingest("n1", "alpha beta")
        self.ingest("s1", "gamma", mode=MODE_SYNC)
        self.run_for(3)
        self.assertEqual((self.paid, {row.attempts for row in self.every_row()}), ([], {0}))
        self.known()
        self.run_for(2)
        self.assertEqual(sorted(mode for _, mode, _ in self.paid), [MODE_BATCH, MODE_SYNC])
        self.assertEqual(self.vector_count(spec=LATER), 2)
        self.assertEqual((self.queue(), self.rag.pending.held("A")), ({}, None))

    def test_nothing_is_given_up_however_long_it_takes(self):
        self.ingest("n1", "alpha beta")
        self.ingest("s1", "gamma", mode=MODE_SYNC)
        self.run_for(50)
        self.assertEqual((self.paid, {row.attempts for row in self.every_row()}), ([], {0}))
        self.assertEqual(self.sink.total(metrics.ITEMS_PARKED), 0)
        self.assertEqual(self.sink.total(metrics.ADAPTER_ERRORS, adapter="pipeline", operation="embed"), 0)
        # It is looked for with every pass, and not after longer and longer waits.
        self.assertGreater(self.errors("hold"), 140)
        self.known()
        self.run_for(2)
        self.assertEqual((self.vector_count(spec=LATER), self.queue()), (2, {}))

    def test_a_job_that_is_out_waits_at_the_vendor(self):
        self.known()
        self.ingest("n1", "alpha beta")
        self.assertEqual(self.sweep().submitted, 1)
        self.batch.complete("job-1")
        self.forgotten()
        self.clock.advance(40 * HOUR)
        polled = self.poll()
        self.assertEqual((polled.waiting, polled.abandoned, polled.errors, polled.stored), (1, 0, 0, 0))
        self.assertEqual((self.queue(), self.errors("poll")), ({(MODE_BATCH, STATE_SUBMITTED): 1}, 1))
        self.known()
        self.clock.advance(POLL)
        self.assertEqual((self.poll().stored, len(self.paid)), (1, 1))

    def test_a_job_of_the_model_before_is_given_up_when_its_time_is_over(self):
        self.targets["A"] = EmbedTarget(SMALL.id, "key-a")
        self.ingest("n1", "alpha beta")
        self.sweep()
        self.targets["A"] = EmbedTarget(LATER.id, "key-a")
        self.assertEqual((self.poll().abandoned, self.job_ids()), (0, ["job-1"]))
        self.clock.advance(40 * HOUR)
        self.assertEqual((self.poll().abandoned, self.job_ids()), (1, []))
        self.assertEqual([row.state for row in self.every_row()], [STATE_PENDING])

    def test_other_customers_go_on(self):
        self.targets["B"] = EmbedTarget(SMALL.id, "key-b")
        for partition in "AB":
            self.ingest("n1", "alpha beta", partition=partition)
            self.ingest("s1", "gamma", partition=partition, mode=MODE_SYNC)
        self.run_for(2)
        self.assertEqual((self.vector_count("B"), self.vector_count("A", LATER)), (2, 0))
        self.assertIsNone(self.rag.pending.held("B"))

    def test_a_customer_who_takes_a_known_model_is_embedded(self):
        self.ingest("n1", "alpha beta")
        self.run_for(1)
        self.targets["A"] = EmbedTarget(LARGE.id, "key-a")
        self.run_for(2)
        self.assertEqual((self.vector_count(spec=LARGE), self.queue()), (1, {}))

    def test_a_hold_there_is_stays_as_it_is(self):
        hold = Hold(self.clock() + 5 * HOUR, 4, "key_rejected")
        self.rag.pending.hold("A", hold)
        self.ingest("n1", "alpha beta")
        self.assertEqual(self.rag.pending.held("A"), hold)

    def test_an_item_that_may_not_be_embedded_holds_nobody(self):
        self.rag.may_embed = lambda partition, kind: False
        self.assertEqual(self.ingest("n1", "alpha beta"), IngestReport(chunks=1, not_allowed=True))
        self.assertEqual((self.keyword("alpha"), self.queue(), self.rag.pending.held("A")), (["n1"], {}, None))

    def test_a_host_without_vectors_or_a_queue_has_the_words(self):
        for missing in ("vectors", "pending"):
            with self.subTest(missing=missing):
                self.rag = self.make_rag(**{missing: None})
                self.assertEqual(self.ingest("n1", "alpha beta"), IngestReport(chunks=1))
                self.assertEqual(self.keyword("alpha"), ["n1"])

    def test_a_model_whose_vendor_this_host_does_not_have_waits_too(self):
        self.known()
        self.ingest("n1", "alpha beta")
        vendor = self.rag.vendors.pop("hash")
        swept = self.sweep()
        self.assertEqual((swept.waiting, swept.failed, self.rag.pending.held("A").code), (1, 0, CODE))
        self.rag.vendors["hash"] = vendor
        self.clock.advance(POLL)
        self.assertEqual(self.sweep().submitted, 1)

    def test_an_edit_and_a_deletion_while_it_waits(self):
        self.ingest("n1", "alpha beta")
        self.ingest("n2", "gamma")
        self.ingest("n1", "delta", version=2)
        self.rag.delete("A", KIND, "n2")
        self.assertEqual((self.keyword("alpha"), self.keyword("delta"), self.keyword("gamma")), ([], ["n1"], []))
        self.known()
        self.run_for(2)
        self.assertEqual((self.vector_count(spec=LATER), self.semantic("delta", spec=LATER)), (1, ["n1"]))


if __name__ == "__main__":
    unittest.main()
