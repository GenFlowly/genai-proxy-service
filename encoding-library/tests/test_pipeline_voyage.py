"""The write pipeline over Voyage's own batch adapter, against its Files and
Batches endpoints in memory: what is sent, read and deleted there."""
import json
import unittest

from conformance.fake_batch_vendor import FakeVoyageBatches
from pipeline_case import HOUR, KIND, LATE, POLL, SMALL, Killed, PipelineCase, kill, once, once_a_job_becomes

from encoding_library.adapters.memory import HashVendor, hash_vectors
from encoding_library.adapters.voyage_batch import VoyageBatch
from encoding_library.core import metrics
from encoding_library.core.config import MODE_BATCH
from encoding_library.core.embed.calls import CONTEXT_WINDOW_CHUNKS
from encoding_library.core.pipeline.stores import PHASE_SUBMITTED, STATE_PENDING, STATE_SUBMITTED
from encoding_library.core.registry import ModelSpec
from encoding_library.core.types import EmbedTarget

KEY = "pa-test"
PLAIN = ModelSpec("voyage/voyage-4-large", "voyage", "voyage-4-large", SMALL.dims, 8000, batch_capable=True)
CONTEXTUAL = ModelSpec("voyage/voyage-context-4", "voyage", "voyage-context-4", SMALL.dims, 8000, batch_capable=True,
                       contextual=True)
CHUNKS = ["revenue grew this quarter", "it was the third rise in a row"]


class VoyagePipelineTest(PipelineCase):
    spec = PLAIN

    def setUp(self):
        super().setUp()
        self.server = FakeVoyageBatches(dims=SMALL.dims, key=KEY)
        vendor = HashVendor(batch=VoyageBatch(self.server, clock=self.clock, backoff=0))
        vendor.name = "voyage"
        self.rag.vendors["voyage"] = vendor
        self.rag.registry.add(self.spec)
        self.targets = {"A": EmbedTarget(self.spec.id, KEY)}
        self.ingest("n1", "\n\n".join(CHUNKS))
        self.clock.advance(1)
        self.ingest("n2", "costs did not move")
        self.assertEqual(self.sweep().submitted, 2)

    def assert_n1_is_stored(self):
        for n, vector in enumerate(hash_vectors(CHUNKS, self.spec, [2])):
            stored = self.vectors.stored[("A", KIND, "n1", n)]
            self.assertEqual(len(stored), len(vector))
            for got, wanted in zip(stored, vector):
                self.assertAlmostEqual(got, wanted, places=9)

    def lines_of(self, key, size):
        """The custom ids of the request lines an item went out as: one a
        chunk, or one for the document, which starts with its group id."""
        group, ours = self.sent_as(key)
        self.assertEqual(len(ours), size)
        if self.spec.contextual:
            ours = [group]
        sent = [line["custom_id"] for line in self.server.lines("batch-1")]
        found = [name for name in sent if any(name.startswith(own) for own in ours)]
        self.assertEqual(len(found), len(ours))
        return found

    def test_from_the_sweep_to_the_index_and_out_of_the_vendors_hands(self):
        self.assertEqual([line["custom_id"] for line in self.server.lines("batch-1")],
                         self.lines_of("n1", 2) + self.lines_of("n2", 1))
        self.assertEqual(self.poll().running, 1)
        self.server.finish("batch-1")
        polled = self.poll()
        self.assertEqual((polled.completed, polled.stored, polled.released, polled.errors), (1, 2, 0, 0))
        self.assert_n1_is_stored()
        self.assertEqual((self.queue(), self.job_ids(), self.server.files), ({}, [], {}))
        self.assertEqual(self.usage, [("A", self.spec.id, 9, 1, "document")])

    def test_a_document_of_several_windows_comes_back_in_order(self):
        chunks = [f"chunk{n} of a long report" for n in range(60)]
        self.ingest("long", "\n\n".join(chunks))
        self.assertEqual(self.sweep().submitted, 1)
        for job_id in self.server.batches:
            self.server.finish(job_id)
        self.assertEqual(self.poll().stored, 3)
        runs = [CONTEXT_WINDOW_CHUNKS] * 2 + [60 - 2 * CONTEXT_WINDOW_CHUNKS]
        for n, vector in enumerate(hash_vectors(chunks, self.spec, runs)):
            for got, wanted in zip(self.vectors.stored[("A", KIND, "long", n)], vector):
                self.assertAlmostEqual(got, wanted, places=9)
        self.assertEqual((self.vector_count(spec=self.spec), self.queue(), self.server.files), (63, {}, {}))

    def test_a_batch_that_ended_early_gives_what_it_finished_and_its_files_are_deleted(self):
        for status in ("expired", "failed"):
            with self.subTest(status=status):
                self.server.finish("batch-1", status, reached=len(self.lines_of("n1", 2)))
                polled = self.poll()
                self.assertEqual((polled.failed, polled.stored, polled.released), (1, 1, 1))
                self.assert_n1_is_stored()
                self.assertEqual(self.rows(), [("n2", 1, STATE_PENDING)])
                self.assertEqual(self.server.files, {})
                self.assertEqual(self.sink.total(metrics.ITEMS_RELEASED, vendor="voyage", code=status), 1)
                self.setUp()

    def test_a_batch_that_failed_with_nothing_has_its_input_deleted_too(self):
        self.server.batches["batch-1"]["status"] = "failed"
        polled = self.poll()
        self.assertEqual((polled.failed, polled.stored, polled.released), (1, 0, 2))
        self.assertEqual((self.server.files, self.usage), ({}, []))

    def test_a_refused_document_is_embedded_by_the_poll_that_learns_it(self):
        refused = {"status_code": 400, "body": {"detail": "too long"}}
        self.server.finish("batch-1", errors={self.lines_of("n2", 1)[0]: (refused, None)})
        polled = self.poll()
        self.assertEqual((polled.completed, polled.stored, polled.released, polled.errors), (1, 1, 1, 1))
        self.assertEqual((polled.overdue.items, self.queue(), len(self.server.batches)), (1, {}, 1))
        self.assertEqual(self.sink.total(metrics.ITEMS_RELEASED, vendor="voyage", code="http_400"), 1)

    def test_a_poll_killed_before_it_is_done_reads_the_results_again(self):
        self.server.finish("batch-1")
        once(self.rag.pending, "settle", kill)
        with self.assertRaises(Killed):
            self.poll()
        self.clock.advance(POLL)
        self.assertEqual(self.poll().stored, 2)
        self.assert_n1_is_stored()
        self.assertEqual((self.queue(), self.server.files), ({}, {}))

    def test_a_batch_that_ends_before_its_sweep_has_recorded_it_waits_for_the_next_poll(self):
        self.server.finish("batch-1")
        self.poll()
        self.ingest("n3", "words of n3")

        def done_already():
            self.server.finish("batch-2")
            self.assertEqual((self.poll().running, self.queue()), (1, {(MODE_BATCH, STATE_SUBMITTED): 1}))

        once_a_job_becomes(PHASE_SUBMITTED, self.rag.jobs, done_already)
        self.assertEqual(self.sweep().submitted, 1)
        self.assertEqual(self.poll().stored, 1)
        self.assertEqual((self.queue(), self.job_ids(), self.vector_count(spec=self.spec)), ({}, [], 4))

    def test_a_batch_past_the_cutoff_is_cancelled_and_its_text_deleted(self):
        self.server.run("batch-1")
        self.clock.advance(LATE)
        polled = self.poll()
        self.assertEqual((polled.abandoned, polled.overdue.items), (1, 2))
        self.assertEqual(self.server.batches["batch-1"]["status"], "cancelling")
        self.assertEqual(self.server.files, {})
        self.assert_n1_is_stored()

    def test_a_deleted_partitions_text_is_deleted_there_with_its_target(self):
        report = self.rag.delete_partition("A", target=self.targets["A"], now=self.clock())
        self.assertEqual((report.jobs, report.undiscarded, self.server.files), (1, 1, {}))
        self.assertEqual(self.server.batches["batch-1"]["status"], "cancelling")
        self.server.settle("batch-1")
        report = self.rag.delete_partition("A", target=self.targets["A"], now=self.clock())
        self.assertEqual((report.jobs, report.undiscarded, self.every_job()), (1, 0, []))

    def test_what_a_dying_sweep_left_there_is_found_and_deleted(self):
        """The batch exists, and nothing here holds its id."""
        self.ingest("n3", "a note of its own")
        once_a_job_becomes(PHASE_SUBMITTED, self.rag.jobs, kill)
        with self.assertRaises(Killed):
            self.sweep()
        self.assertEqual((sorted(self.server.batches), sorted(self.job_ids())), (["batch-1", "batch-2"], ["job-1", "job-2"]))
        self.clock.advance(HOUR + 1)
        polled = self.poll()
        self.assertEqual((polled.abandoned, polled.released), (1, 1))
        self.assertEqual([batch["status"] for batch in self.server.batches.values()], ["validating", "cancelling"])
        self.assertEqual(set(self.server.files), {self.server.batches["batch-1"]["input_file_id"]})
        self.server.settle("batch-2")
        self.clock.advance(POLL)
        self.assertEqual((self.poll().undiscarded, self.ended_ids()), (0, []))
        self.assertEqual(self.sweep().submitted, 1)
        for job_id in self.server.batches:
            if self.server.batches[job_id]["status"] == "validating":
                self.server.finish(job_id)
        self.assertEqual(self.poll().stored, 3)
        self.assertEqual((self.queue(), self.every_job(), self.server.files), ({}, [], {}))

    def test_no_id_of_ours_is_sent(self):
        sent = json.dumps([(r["path"], r["json"], str(r["files"])) for r in self.server.requests])
        for ours in ('"A"', "n1", "n2", KIND):
            self.assertNotIn(ours, sent)


class VoyageContextualPipelineTest(VoyagePipelineTest):
    spec = CONTEXTUAL


if __name__ == "__main__":
    unittest.main()
