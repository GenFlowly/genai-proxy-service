"""A pass with a deadline over Voyage's own adapters, behind a line on which
every request takes time: nothing it asks of the vendor goes on past the
deadline, and what it did not get to is there for the next pass."""
import dataclasses
import itertools
import unittest
from unittest import mock

from conformance.fake_batch_vendor import FakeVoyageBatches
from conformance.timed_vendor import Timed, with_embeddings
from pipeline_case import KIND, POLL, SMALL, PipelineCase

from encoding_library.adapters.voyage import VoyageVendor
from encoding_library.adapters.voyage_batch import VoyageBatch
from encoding_library.core import metrics
from encoding_library.core.config import MODE_BATCH, MODE_SYNC
from encoding_library.core.pipeline import batch as pipeline_batch
from encoding_library.core.pipeline.stores import PHASE_ENDED, STATE_FAILED, STATE_PENDING, STATE_SUBMITTED, Hold
from encoding_library.core.registry import ModelSpec
from encoding_library.core.types import EmbedTarget

KEY = "pa-test"
SPEC = ModelSpec("voyage/voyage-4-large", "voyage", "voyage-4-large", SMALL.dims, 8000, batch_capable=True)
Server = with_embeddings(FakeVoyageBatches)


def embeddings(method, path):
    return path.endswith("/embeddings")


def uploads(method, path):
    return (method, path) == ("POST", "/v1/files")


def creations(method, path):
    return (method, path) == ("POST", "/v1/batches")


def statuses(method, path):
    return method == "GET" and "/batches/" in path


def downloads(method, path):
    return path.endswith("/content")


def anything(method, path):
    return True


def nothing(method, path):
    return False


class DeadlineCase(PipelineCase):
    def setUp(self):
        super().setUp()
        self.server = Server(dims=SMALL.dims, key=KEY)
        self.line = Timed(self.server)
        self.rag.vendors["voyage"] = VoyageVendor(self.line, backoff=0, max_inputs=4,
                                                  batch=VoyageBatch(self.line, clock=self.clock, backoff=0))
        self.rag.registry.add(SPEC)
        self.targets = {"A": EmbedTarget(SPEC.id, KEY)}
        patch = mock.patch.object(pipeline_batch, "_timer", lambda: self.line.at)
        patch.start()
        self.addCleanup(patch.stop)
        self.rag.register_kind("task")
        self.writes: list[int] = []
        upsert = self.vectors.upsert

        def counted(partition, kind, spec, rows):
            self.writes.append(len(rows))
            return upsert(partition, kind, spec, rows)

        self.vectors.upsert = counted

    def call(self, name, seconds):
        """A pass with so many seconds: it ends in time and blames nobody."""
        began = self.line.at
        report = getattr(self.rag, name)(targets=self.target_of, now=self.clock(), deadline=self.clock() + seconds)
        self.assertLessEqual(self.line.at - began, seconds)
        self.assertIsNone(self.rag.pending.held("A"))
        self.assertEqual({row.attempts for row in self.every_row()} - {0}, set())
        return report

    def until(self, seconds):
        return self.rag.until(self.clock() + seconds, now=self.clock())

    def save(self, items, mode=MODE_BATCH):
        for n in range(items):
            self.queued(f"n{n}", f"word{n} of a note", mode)
            self.clock.advance(1)

    def queued(self, key, text, mode, **fields):
        """A save that has no time left to embed anything."""
        with self.until(0.0):
            self.assertTrue(self.ingest(key, text, mode=mode, **fields).queued)

    def flying(self, items=3):
        self.save(items)
        self.assertEqual(self.sweep().submitted, items)
        self.server.finish("batch-1")

    def assert_all_stored(self, items=3):
        self.assertEqual((self.vector_count(spec=SPEC), self.queue(), self.every_job()), (items, {}, []))
        self.assertEqual(self.server.files, {})


class DeadlineTest(DeadlineCase):
    def test_a_pass_ends_in_time_whatever_hangs(self):
        """What it left goes on when the vendor answers again, in as many passes as it takes."""
        passes = {"embed_pending": (embeddings,), "sweep": (uploads, creations, anything),
                  "poll": (statuses, downloads, anything)}
        for seconds, name in itertools.product((2.0, 16.0, 40.0, 60.0, 100.0, 170.0), passes):
            for hangs in passes[name]:
                if hangs is creations and seconds > 60.0:
                    # It is asked once, for 60 seconds: there is time left after it.
                    continue
                with self.subTest(seconds=seconds, name=name, hangs=hangs.__name__):
                    self.setUp()
                    if name == "poll":
                        self.flying()
                    else:
                        self.save(3, MODE_SYNC if name == "embed_pending" else MODE_BATCH)
                    self.line.hangs = hangs
                    report = self.call(name, seconds)
                    self.assertTrue(report.stopped)
                    self.assertEqual((getattr(report, "failed", 0), getattr(report, "errors", 0)), (0, 0))
                    self.assertEqual(self.sink.total(metrics.ADAPTER_ERRORS, adapter="pipeline"), 0)
                    self.line.hangs = nothing
                    for _ in range(3):
                        self.clock.advance(POLL)
                        self.sweep()
                        for job_id, batch in self.server.batches.items():
                            if batch["status"] == "validating":
                                self.server.finish(job_id)
                            self.server.settle(job_id)
                        self.poll()
                        self.embed_pending()
                    self.assertEqual((self.vector_count(spec=SPEC), self.queue()), (3, {}))

    def test_a_job_whose_status_does_not_come_in_time_is_not_abandoned_for_its_age(self):
        for tries in (self.rag.config.max_attempts, 0):
            self.setUp()
            self.flying()
            (row,) = self.every_job()
            self.assertTrue(self.rag.jobs.change(row, dataclasses.replace(row, tries=tries)))
            self.clock.advance(40 * 3600)
            self.line.hangs = statuses
            polled = self.call("poll", 50.0)
            self.assertEqual((polled.waiting, polled.abandoned, polled.overdue.items), (1, 0, 0))
        self.line.hangs = nothing
        self.assertEqual((self.poll().stored, self.server.embedded), (3, []))
        self.assert_all_stored()

    def test_results_that_did_not_arrive_in_time_are_read_by_the_next_poll(self):
        self.flying()
        self.line.hangs = downloads
        polled = self.call("poll", 100.0)
        self.assertEqual((polled.stopped, polled.stored, polled.retry, polled.errors), (True, 0, 1, 0))
        self.assertEqual(self.queue(), {(MODE_BATCH, STATE_SUBMITTED): 3})
        self.assertEqual(self.server.files.keys() & {"file-output-batch-1"}, {"file-output-batch-1"})
        self.line.hangs = nothing
        polled = self.call("poll", 100.0)
        self.assertEqual((polled.stored, self.server.embedded, len(self.server.batches)), (3, [], 1))
        self.assert_all_stored()

    def test_results_that_never_arrive_in_time_are_given_up_after_as_many_tries_as_an_item_has(self):
        self.flying()
        self.line.hangs = downloads
        polls = 0
        while not self.server.embedded:
            polls += 1
            self.assertLessEqual(polls, self.rag.config.max_attempts + 1)
            self.clock.advance(POLL)
            self.call("poll", 100.0)
        self.assertEqual((polls, len(self.server.embedded)), (self.rag.config.max_attempts + 1, 3))
        self.assert_all_stored()

    def test_a_download_that_was_not_begun_uses_up_nothing(self):
        self.flying()
        for _ in range(self.rag.config.max_attempts + 2):
            self.clock.advance(POLL)
            polled = self.call("poll", 10.0)
            self.assertEqual((polled.stopped, polled.retry, polled.failed), (True, 1, 0))
        self.assertEqual([row.tries for row in self.every_job()], [0])
        self.assertEqual(self.poll().stored, 3)

    def test_a_download_that_brought_something_first_uses_up_nothing(self):
        """Of two files the second is always cut: the next polls have nothing new in the first."""
        self.save(3)
        self.sweep()
        self.server.finish("batch-1", reached=2)
        self.line.hangs = lambda method, path: path == "/v1/files/file-error-batch-1/content"
        for stored, tries in ((2, 0), (0, 1), (0, 2)):
            self.assertEqual(self.call("poll", 100.0).stored, stored)
            self.assertEqual([row.tries for row in self.every_job()], [tries])
            self.clock.advance(3600)

    def test_what_was_cut_does_not_say_that_batch_jobs_work(self):
        self.flying()
        name = "batch-off:" + SPEC.id
        self.rag.pending.hold(name, Hold(self.clock() - 1, 1))
        self.line.hangs = downloads
        self.call("poll", 100.0)
        self.assertIsNotNone(self.rag.pending.held(name))
        self.line.hangs = nothing
        self.poll()
        self.assertIsNone(self.rag.pending.held(name))

    def test_the_job_that_finds_out_whether_batch_jobs_work_is_used_up_by_being_sent_only(self):
        name = "batch-off:" + SPEC.id
        for seconds, hangs, waits in ((10.0, nothing, 1), (50.0, uploads, 2)):
            with self.subTest(seconds=seconds):
                self.setUp()
                off = Hold(self.clock() - 1, 1)
                self.rag.pending.hold(name, off)
                self.save(3)
                self.line.hangs = hangs
                self.call("sweep", seconds)
                self.assertEqual(self.rag.pending.held(name).waits, waits)
                self.assertEqual(self.rag.pending.held(name) == off, waits == 1)

    def test_a_poll_whose_overdue_items_there_is_no_time_for_says_so(self):
        self.save(3)
        self.clock.advance(13 * 3600)
        polled = self.call("poll", 10.0)
        self.assertEqual((polled.stopped, polled.overdue.waiting, polled.overdue.items), (True, 3, 0))

    def test_the_store_that_is_away_is_not_the_downloads_fault(self):
        """The error file is cut, and what the other one brought cannot be stored."""
        self.save(3)
        self.sweep()
        self.server.finish("batch-1", reached=2)
        self.line.hangs = lambda method, path: path == "/v1/files/file-error-batch-1/content"
        self.vectors.fail_next = 100
        self.rag.poll(targets=self.target_of, now=self.clock(), deadline=self.clock() + 100.0)
        self.assertEqual([row.tries for row in self.every_job()], [0])

    def test_a_submit_that_was_cut_is_looked_for_and_deleted(self):
        for hangs, seconds in ((uploads, 50.0), (creations, 50.0)):
            with self.subTest(hangs=hangs.__name__):
                self.setUp()
                self.save(3)
                self.line.hangs = hangs
                real, sent = self.server.request, []

                def arrives(*args, **kwargs):
                    """The vendor has it all the same."""
                    sent.append(args)
                    return real(*args, **kwargs)

                line = self.line.request

                def request(vendor, method, path, **kwargs):
                    if hangs(method, path) and not sent:
                        arrives(vendor, method, path, **kwargs)
                    return line(vendor, method, path, **kwargs)

                self.line.request = request
                swept = self.call("sweep", seconds)
                self.assertEqual((swept.stopped, swept.waiting, swept.failed), (True, 3, 0))
                self.assertEqual([row.phase for row in self.every_job()], [PHASE_ENDED])
                self.assertEqual(self.queue(), {(MODE_BATCH, STATE_PENDING): 3})
                self.assertTrue(self.server.files)
                self.line.hangs = nothing
                self.clock.advance(3700)
                self.poll()
                for job_id in self.server.batches:
                    self.server.settle(job_id)
                self.clock.advance(3700)
                self.poll()
                self.assertEqual((self.server.files, self.every_job()), ({}, []))

    def test_what_is_written_after_the_deadline(self):
        """As README.md tells a host that works out its margin."""
        self.rag.config = dataclasses.replace(self.rag.config, store_rows=2)
        self.save(4, MODE_SYNC)
        self.line.seconds = 20.0
        written = len(self.vectors.written)
        report = self.call("embed_pending", 20.5)
        self.assertEqual((report.stopped, report.items, len(self.writes), written), (True, 4, 2, 0))
        self.line.seconds = 1.0
        for n in range(20):
            for kind in (KIND, "task"):
                self.queued(f"m{n}", f"word{n} of a note", MODE_BATCH, kind=kind)
        self.assertEqual(self.sweep().submitted, 40)
        self.server.finish("batch-1")
        self.writes.clear()
        self.line.seconds = 20.0
        # What the job is, twice, and its results.
        polled = self.call("poll", 60.5)
        self.assertEqual((polled.stopped, polled.stored > 0), (True, True))
        self.assertLessEqual(len(self.writes), 3)

    def test_a_poll_ends_no_more_jobs_after_the_deadline(self):
        self.targets["B"] = self.targets["A"]
        for partition in "AB":
            self.ingest("n1", "words of a note", partition=partition)
        self.sweep()
        for job_id in self.server.batches:
            self.server.run(job_id)
        self.clock.advance(40 * 3600)
        self.line.seconds = 10.0
        polled = self.call("poll", 21.0)
        self.assertEqual((polled.stopped, polled.running, polled.abandoned), (True, 2, 1))
        self.line.seconds = 1.0
        self.assertEqual(self.poll().abandoned, 1)

    def test_a_submit_there_is_no_time_for_leaves_no_job(self):
        self.save(3)
        swept = self.call("sweep", 10.0)
        self.assertEqual((swept.stopped, swept.waiting, swept.failed, swept.jobs), (True, 3, 0, 0))
        self.assertEqual((self.every_job(), self.server.requests), ([], []))
        self.assertEqual(self.queue(), {(MODE_BATCH, STATE_PENDING): 3})

    def test_a_long_item_goes_on_where_the_deadline_cut_it(self):
        """Six calls of four texts and 20 seconds each, two in a pass."""
        texts = [f"part{n} of a long note" for n in range(24)]
        self.queued("long", "\n\n".join(texts), MODE_SYNC)
        self.line.seconds = 20.0
        passes = 0
        while self.queue():
            passes += 1
            self.assertLessEqual(passes, 3)
            self.clock.advance(POLL)
            began = self.line.at
            self.rag.embed_pending(targets=self.target_of, now=self.clock(), deadline=self.clock() + 50.0)
            self.assertLessEqual(self.line.at - began, 50.0)
            self.assertIsNone(self.rag.pending.held("A"))
        self.assertEqual((passes, self.server.embedded, self.vector_count(spec=SPEC)), (3, texts, 24))

    def test_a_long_item_that_every_process_begins_anew_is_parked(self):
        self.queued("long", "\n\n".join(f"part{n} of a long note" for n in range(24)), MODE_SYNC)
        self.line.seconds = 20.0
        for tried in range(self.rag.config.max_attempts):
            self.assertEqual([row.attempts for row in self.every_row()], [tried])
            self.clock.advance(24 * 3600)
            self.rag.embed_pending(targets=self.target_of, now=self.clock(), deadline=self.clock() + 50.0)
            self.rag.progress.forget("A")
        self.assertEqual(self.queue(), {(MODE_SYNC, STATE_FAILED): 1})
        self.assertEqual(self.sink.total(metrics.ITEMS_PARKED, code="cut_short"), 1)

    def test_one_customers_slow_vendor_does_not_count_against_them(self):
        self.save(2, MODE_SYNC)
        self.line.hangs = embeddings
        for _ in range(3):
            self.clock.advance(POLL)
            report = self.call("embed_pending", 30.0)
            self.assertEqual((report.stopped, report.waiting, report.failed), (True, 2, 0))
        self.line.hangs = nothing
        self.assertEqual(self.embed_pending().items, 2)


class UntilTest(DeadlineCase):
    """`Rag.until`, for the calls that take no deadline."""

    def test_a_save_whose_vectors_do_not_come_in_time_waits_in_the_queue(self):
        self.line.hangs = embeddings
        with self.until(20.0):
            report = self.ingest("n1", "words of a note", mode=MODE_SYNC)
        self.assertEqual((self.line.at, report.queued, report.embedded, self.keyword("words")), (20.0, True, False, ["n1"]))
        self.assertEqual([row.attempts for row in self.every_row()], [0])
        self.line.hangs = nothing
        self.assertEqual(self.embed_pending().items, 1)

    def test_a_deletion_ends_in_time_and_goes_on_later(self):
        self.flying()
        self.line.hangs = anything
        with self.until(30.0):
            report = self.rag.delete_partition("A", target=self.targets["A"], now=self.clock())
        self.assertLessEqual(self.line.at, 32.0)
        self.assertEqual((report.jobs, report.undiscarded, report.no_key, self.vector_count(spec=SPEC)), (1, 1, 0, 0))
        self.line.hangs = nothing
        with self.until(30.0):
            report = self.rag.end_jobs("A", target=self.targets["A"], now=self.clock())
        self.assertEqual((report.undiscarded, self.server.files, self.every_job()), (0, {}, []))

    def test_the_shorter_of_two_holds(self):
        self.save(2, MODE_SYNC)
        self.line.hangs = embeddings
        began = self.line.at
        with self.until(20.0):
            self.call("embed_pending", 500.0)
        self.assertEqual(self.line.at - began, 20.0)

    def test_a_search_answers_by_words(self):
        self.ingest("n1", "words of a note", mode=MODE_SYNC)
        self.line.hangs = embeddings
        began = self.line.at
        with self.until(16.0):
            found = self.rag.search(["A"], "words", kinds=[KIND], targets=self.targets)
        self.assertLessEqual(self.line.at - began, 16.0)
        self.assertEqual([hit.ref.key for hit in found.hits], ["n1"])


if __name__ == "__main__":
    unittest.main()
