"""What the write pipeline pays for while something is wrong, over simulated
days: an item no store takes, an outage, a slow batch, an answer that another
batch would only repeat."""
import dataclasses
import os
import tempfile
import unittest

from dynamo_queue_table import DynamoCase
from pipeline_case import HOUR, KIND, LARGE, POLL, ScheduleCase, chunk

from encoding_library.adapters.dynamo_pending import DynamoJobs, DynamoPending
from encoding_library.adapters.sqlite_db import Database
from encoding_library.adapters.sqlite_pending import SqliteJobs, SqlitePending
from encoding_library.core import metrics
from encoding_library.core.config import MODE_BATCH, MODE_SYNC, RagConfig
from encoding_library.core.embed.protocol import BatchLimits, EmbedderUnavailable, EmbeddingError
from encoding_library.core.pipeline.batch import EmbedReport
from encoding_library.core.pipeline.stores import STATE_FAILED, STATE_PENDING, Hold
from encoding_library.core.types import EmbedTarget

DAY = 24 * HOUR


class StoreDown(Exception):
    """A driver's error: it says nothing of whose failure it is."""


class UnstorableItemTest(ScheduleCase):
    def test_over_30_days_it_is_embedded_eight_times_and_parked(self):
        for mode in (MODE_SYNC, MODE_BATCH):
            with self.subTest(mode=mode):
                self.unstorable["bad"] = ValueError("a key over the limit")
                self.ingest("bad", "alpha", mode=mode)
                self.ingest("good", "beta", mode=mode)
                self.run_for(30 * 24)
                self.assertEqual(self.times_paid("alpha"), 8)
                self.assertEqual(self.times_paid("beta"), 1)
                ((key, parked),) = self.queue().items()
                self.assertEqual((key[1], parked), (STATE_FAILED, 1))
                self.assertEqual(self.sink.total(metrics.ITEMS_PARKED, kind=KIND, code="ValueError"), 1)
                seen = self.sink.observations[(metrics.PENDING_ITEMS, (("mode", key[0]), ("state", "failed")))]
                self.assertEqual(seen[-1], 1)
                self.assertEqual((self.keyword("alpha"), self.semantic("beta")), (["bad"], ["good"]))
                self.assertLess(self.paid[-1][0], 48.0)

                self.unstorable.clear()
                self.ingest("bad", "alpha again", 2, mode=mode)
                self.run_for(6)
                self.assertEqual((self.semantic("again"), self.queue(), self.times_paid("alpha again")), (["bad"], {}, 1))
                self.setUp()

    def test_each_wait_is_twice_the_one_before(self):
        self.unstorable["bad"] = ValueError("no")
        self.ingest("bad", "alpha", mode=MODE_SYNC)
        self.run_for(48)
        waits = [round((after - before) * 6) for (before, *_), (after, *_) in zip(self.paid, self.paid[1:])]
        self.assertEqual(waits, [1, 2, 4, 8, 16, 32, 64])

    def test_the_wait_stops_growing_at_twelve_hours_and_the_limit_is_configuration(self):
        self.rag = self.make_rag(config=RagConfig(max_attempts=11))
        self.unstorable["bad"] = ValueError("no")
        self.ingest("bad", "alpha", mode=MODE_SYNC)
        self.run_for(5 * 24)
        waits = [round((after - before) * 6) for (before, *_), (after, *_) in zip(self.paid, self.paid[1:])]
        self.assertEqual(waits, [1, 2, 4, 8, 16, 32, 64, 72, 72, 72])

    def test_a_vector_of_another_length_every_time_is_bounded_too(self):
        real = self.vendor.embed
        self.vendor.embed = lambda texts, **kw: dataclasses.replace(answer := real(texts, **kw),
                                                                    vectors=[v[:-1] for v in answer.vectors])
        self.ingest("bad", "alpha")
        self.batch.short = {chunk("A", KIND, "bad", 1, 0)}
        self.run_for(30 * 24)
        self.assertEqual([mode for _, mode, _ in self.paid], [MODE_BATCH] + [MODE_SYNC] * 7)
        self.assertEqual(self.queue(), {(MODE_SYNC, STATE_FAILED): 1})

    def test_an_error_that_does_not_say_whose_it_is_counts_once_another_item_is_stored(self):
        self.unstorable["bad"] = StoreDown("refused")
        self.queue_only("bad", "alpha")
        self.run_for(30 * 24, each=lambda tick: self.queue_only(f"n{tick}", f"word{tick}") if tick % 6 == 5 else None)
        self.assertEqual(self.queue(), {(MODE_SYNC, STATE_FAILED): 1})
        self.assertLessEqual(self.times_paid("alpha"), 12)
        self.assertEqual(self.sink.total(metrics.ITEMS_PARKED, kind=KIND, code="StoreDown"), 1)
        self.assertEqual({self.times_paid(f"word{tick}") for tick in range(5, 30 * 144, 6)}, {1})

    def test_alone_it_cannot_be_told_from_a_store_that_refuses_writes_and_is_tried_twice_a_day_at_most(self):
        self.unstorable["bad"] = StoreDown("refused")
        self.queue_only("bad", "alpha")
        self.run_for(30 * 24)
        self.assertEqual(self.attempts(), {"bad": 0})
        self.assertLessEqual(self.times_paid("alpha"), 70)
        last_day = [at for at, *_ in self.paid if at > 29 * 24]
        self.assertLessEqual(len(last_day), 2)

    def queue_only(self, key, text):
        """A synchronous row whose save did not embed it."""
        online, self.vendor.online = self.vendor.online, False
        self.ingest(key, text, mode=MODE_SYNC)
        self.vendor.online = online


class OutageCases:
    """24 hours in which something every item needs is away."""
    OUTAGE = 24.0

    def items(self):
        return [f"b{n}" for n in range(4)] + [f"s{n}" for n in range(4)]

    def outage(self, begin, end):
        """Batches in flight, rows waiting and saves during it; then the time it takes to store everything."""
        for n in range(2):
            self.ingest(f"b{n}", f"batch{n} words")
        self.sweep()
        begin()
        for n in range(2):
            self.save(f"s{n}", f"sync{n} words")

        def saves(tick):
            if tick == 30:
                self.save("s2", "sync2 words")
                self.ingest("b2", "batch2 words")
            if tick == 120:
                self.save("s3", "sync3 words")
                self.ingest("b3", "batch3 words")

        self.run_for(self.OUTAGE, each=saves)
        self.assertEqual({state for _, state in self.queue()} - {"pending", "submitted"}, set())
        self.assertEqual(set(self.attempts().values()), {0})
        paid = len(self.paid)
        end()
        for tick in range(6 * 24):
            if not self.queue():
                break
            self.run_for(1 / 6)
        self.assertEqual((self.queue(), self.job_ids()), ({}, []))
        self.assertEqual(sorted({w[3] for w in self.vectors.written}), sorted(self.items()))
        self.assertEqual(self.sink.total(metrics.ITEMS_PARKED), 0)
        self.assertIsNone(self.rag.pending.held("A"))
        return tick / 6, paid

    def save(self, key, text):
        try:
            self.ingest(key, text, mode=MODE_SYNC)
        except StoreDown:
            pass

    def vendor_says(self, make_error):
        """Every call of the vendor fails, the batch ones too."""
        real = {name: getattr(self.batch, name) for name in ("submit", "status", "results", "cancel")}
        embed = self.vendor.embed

        def refuse(*args, **kwargs):
            self.refused = getattr(self, "refused", 0) + 1
            raise make_error()

        def begin():
            self.vendor.embed = refuse
            for name in real:
                setattr(self.batch, name, refuse)

        def end():
            self.vendor.embed = embed
            for name, call in real.items():
                setattr(self.batch, name, call)

        return begin, end

    def test_a_vendor_that_refuses_or_is_away(self):
        for code, make_error in (("key_rejected", lambda: EmbeddingError("key_rejected")),
                                 ("quota_exhausted", lambda: EmbeddingError("quota_exhausted")),
                                 ("rate_limited", lambda: EmbeddingError("rate_limited", retriable=True)),
                                 ("unavailable", lambda: EmbedderUnavailable("down"))):
            with self.subTest(code=code):
                self.refused = 0
                hours, paid = self.outage(*self.vendor_says(make_error))
                self.assertEqual(paid, 1)
                self.assertLessEqual(hours, 4.0)
                # Free calls: the job is asked about at every poll, a submit is tried at every sweep.
                self.assertLess(self.refused, 250)
                self.assertEqual(self.batch.cancelled, [])
                self.assertEqual({self.times_paid(f"batch{n} words") for n in range(4)}, {1})
                self.setUp()

    def test_an_offline_machine(self):
        def turn(online):
            self.vendor.online = online

        hours, paid = self.outage(lambda: turn(False), lambda: turn(True))
        self.assertLessEqual(hours, 3.0)
        self.assertEqual({self.times_paid(f"sync{n} words") for n in range(4)}, {1})

    def test_a_vector_store_that_is_away(self):
        asked = {name: getattr(self.vectors, name) for name in ("count", "versions")}

        def begin():
            self.store_error = StoreDown("no route")

            def away(*args, **kwargs):
                raise StoreDown("no route")

            for name in asked:
                setattr(self.vectors, name, away)

        def end():
            self.store_error = None
            for name, answers in asked.items():
                setattr(self.vectors, name, answers)

        hours, paid = self.outage(begin, end)
        self.assertLessEqual(hours, 4.0)
        self.assertEqual({self.times_paid(f"batch{n} words") for n in range(4)}, {1})
        # A save embeds on the spot; the first pass learns the store is away; the last one stores.
        self.assertLessEqual(max(self.times_paid(f"sync{n} words") for n in range(4)), 3)

    def test_a_vector_store_that_answers_and_takes_nothing(self):
        def begin():
            self.store_error = StoreDown("the cluster is full")

        def end():
            self.store_error = None

        hours, paid = self.outage(begin, end)
        self.assertLessEqual(hours, 13.0)
        self.assertEqual({self.times_paid(f"batch{n} words") for n in range(4)}, {1})
        tries = sum(self.times_paid(f"sync{n} words") for n in range(4))
        self.assertLessEqual(tries, 4 + 4 + 12)


class SlowBatchCases:
    """A job is its vendor's until the vendor's time is over."""

    def test_a_job_that_finishes_at_hour_23_of_24_is_stored_and_paid_once(self):
        self.batch.limits = BatchLimits(max_inputs=1000, max_bytes=1_000_000, completion_window_hours=24.0)
        self.vendor_hours = 23.0
        self.ingest("n1", "alpha")
        self.run_for(24)
        self.assertEqual([(at, mode) for at, mode, _ in self.paid], [(0.0, MODE_BATCH)])
        self.assertEqual((self.semantic("alpha"), self.queue(), self.batch.cancelled), (["n1"], {}, []))

    def test_one_that_never_finishes_is_given_the_window_and_an_hour(self):
        self.batch.limits = BatchLimits(max_inputs=1000, max_bytes=1_000_000, completion_window_hours=24.0)
        self.vendor_hours = 1000.0
        self.ingest("n1", "alpha")
        self.run_for(25)
        self.assertEqual((self.batch.cancelled, len(self.paid)), ([], 1))
        self.run_for(0.5)
        self.assertEqual((self.batch.cancelled, self.batch.discarded), (["job-1"], ["job-1"]))
        self.assertEqual([mode for _, mode, _ in self.paid], [MODE_BATCH, MODE_SYNC])
        self.assertEqual((self.semantic("alpha"), self.queue()), (["n1"], {}))

    def test_the_window_counts_from_the_submission_not_from_the_save(self):
        self.vendor_hours = 12.5
        self.ingest("n1", "alpha")
        target = self.targets.pop("A")
        self.run_for(11.5)
        self.targets["A"] = target
        self.run_for(14)
        self.assertEqual([(at, mode) for at, mode, _ in self.paid], [(11.5, MODE_BATCH)])
        self.assertEqual((self.semantic("alpha"), self.queue(), self.batch.cancelled), (["n1"], {}, []))

    def test_a_finished_job_whose_results_wait_for_a_store_is_not_given_up(self):
        self.ingest("n1", "alpha")
        self.sweep()
        self.batch.complete("job-1")
        self.clock.advance(20 * HOUR)
        chunks = self.rag.text.chunks

        def away(*args):
            raise StoreDown("no route")

        self.rag.text.chunks = away
        polled = self.poll()
        self.assertEqual((polled.retry, polled.abandoned, self.job_ids()), (1, 0, ["job-1"]))
        self.assertEqual((self.batch.cancelled, self.batch.discarded), ([], []))
        self.rag.text.chunks = chunks
        self.clock.advance(HOUR)
        self.assertEqual((self.poll().stored, len(self.paid)), (1, 1))

    def test_an_item_in_no_job_is_embedded_at_the_cutoff_all_the_same(self):
        self.batch.limits = BatchLimits(max_inputs=1000, max_bytes=1_000_000, completion_window_hours=24.0)
        self.batch.refuse_keys = {"key-a"}
        self.ingest("n1", "alpha")
        self.run_for(13)
        ((at, mode, _),) = self.paid
        self.assertEqual(mode, MODE_SYNC)
        self.assertTrue(12.0 <= at <= 12.2, at)


class DirectAnswerCases:
    """An answer that another batch would only repeat."""

    def refuse(self, *keys, code="http_400"):
        real = self.batch.results

        def results(job, *, key):
            for result in real(job, key=key):
                sent_as = self.batch._sent_as(job.job_id, result)
                names = {name for key in keys for name in self.sent_as(key, job_id=job.job_id)[1]}
                yield dataclasses.replace(result, vector=None, error=code) if sent_as in names else result

        self.batch.results = results

    def test_the_poll_that_learns_it_embeds_the_item(self):
        for code in ("http_400", "input_too_large", "wrong_dims"):
            with self.subTest(code=code):
                if code == "wrong_dims":
                    self.batch.short = {chunk("A", KIND, "n1", 1, 0)}
                else:
                    self.refuse("n1", code=code)
                self.ingest("n1", "alpha")
                self.ingest("n2", "beta")
                self.sweep()
                self.batch.complete("job-1")
                polled = self.poll()
                self.assertEqual((polled.stored, polled.released, polled.overdue), (1, 1, EmbedReport(items=1, chunks=1)))
                self.assertEqual([(mode, texts) for _, mode, texts in self.paid],
                                 [(MODE_BATCH, ("alpha", "beta")), (MODE_SYNC, ("alpha",))])
                self.assertEqual((self.queue(), self.job_ids()), ({}, []))
                self.assertEqual(self.sink.total(metrics.ITEMS_RELEASED, code=code), 1)
                self.setUp()

    def test_what_is_over_the_budget_is_never_batched_again(self):
        self.rag = self.make_rag(config=RagConfig(embed_pass_chunks=2))
        self.refuse(*[f"n{n}" for n in range(5)])
        for n in range(5):
            self.ingest(f"n{n}", f"word{n}")
            self.clock.advance(1)
        self.sweep()
        self.batch.complete("job-1")
        self.assertEqual(self.poll().overdue.items, 2)
        self.assertEqual(self.queue(), {(MODE_SYNC, STATE_PENDING): 3})
        self.assertEqual({row.attempts for row in self.every_row()}, {1})
        self.run_for(1)
        self.assertEqual((self.queue(), len(self.batch.submitted)), ({}, 1))

    def test_an_item_the_store_refuses_then_is_not_bought_twice_in_a_poll(self):
        """Neither one no batch would answer, nor one whose job nobody can read."""
        def unreadable(job, *, key):
            raise EmbeddingError("redirected")

        for prepare in (lambda: self.refuse("n1"), lambda: setattr(self.batch, "results", unreadable)):
            self.setUp()
            prepare()
            self.unstorable["n1"] = StoreDown("this one")
            self.ingest("n1", "alpha")
            self.sweep()
            self.clock.advance(12.5 * HOUR)
            self.batch.complete("job-1")
            self.assertEqual(self.poll().overdue, EmbedReport(failed=1))
            self.assertEqual([mode for _, mode, _ in self.paid], [MODE_BATCH, MODE_SYNC])

    def test_the_attempts_still_count(self):
        self.refuse("n1")
        self.unstorable["n1"] = ValueError("nor this")
        self.ingest("n1", "alpha")
        self.sweep()
        self.batch.complete("job-1")
        self.assertEqual(self.poll().overdue, EmbedReport(failed=1))
        self.assertEqual([(row.mode, row.attempts) for row in self.every_row()], [(MODE_SYNC, 2)])
        self.run_for(30 * 24 if self.long_runs else 24)
        self.assertEqual(len(self.paid), 8)
        self.assertEqual(self.queue(), {(MODE_SYNC, STATE_FAILED): 1})

    def test_a_line_refused_for_its_key_or_rate_is_no_attempt(self):
        for code in ("http_429", "http_401", "http_500"):
            with self.subTest(code=code):
                self.refuse("n1", "n2", code=code)
                self.ingest("n1", "alpha")
                self.ingest("n2", "beta")
                self.sweep()
                self.batch.complete("job-1")
                polled = self.poll()
                self.assertEqual((polled.released, polled.overdue), (2, EmbedReport()))
                self.assertEqual(self.attempts(), {"n1": 0, "n2": 0})
                held = code == "http_401"
                self.assertEqual(self.rag.pending.held("A"), Hold(self.clock() + POLL, 1, code) if held else None)
                self.assertEqual(self.sweep().jobs, 0 if held else 1)
                self.setUp()

    def test_a_line_that_fails_without_a_reason_goes_out_again_and_never_past_its_cutoff(self):
        self.vendor_hours = 0.0
        self.refuse("n1", code="failed")
        self.ingest("n1", "alpha")
        self.run_for(13)
        self.assertEqual([mode for _, mode, _ in self.paid][-1], MODE_SYNC)
        self.assertTrue(12.0 <= self.paid[-1][0] <= 12.5, self.paid[-1])
        self.assertEqual((self.queue(), self.semantic("alpha")), ({}, ["n1"]))
        self.assertLessEqual(len(self.paid), 8)


class HoldCases:
    def test_a_customer_whose_key_is_refused_is_left_alone_and_the_others_are_not(self):
        self.targets["B"] = EmbedTarget(LARGE.id, "key-b")
        self.rag.pending.hold("A", Hold(self.clock() + HOUR, 2, "key_rejected"))
        for partition in ("A", "B"):
            self.ingest("n1", "alpha", partition=partition)
        swept = self.sweep()
        self.assertEqual((swept.passed_over, swept.submitted), (1, 1))
        self.assertEqual([row.partition for row in self.every_job()], ["B"])
        self.clock.advance(HOUR)
        self.assertEqual(self.sweep().submitted, 1)
        for job_id in self.job_ids():
            self.batch.complete(job_id)
        self.assertEqual(self.poll().stored, 2)
        self.assertIsNone(self.rag.pending.held("A"))

    def test_a_hold_that_ended_long_ago_is_another_failures(self):
        """Every hold in a row lasts longer; one that ended more than the longest wait ago is not in it."""
        for since, waits in ((POLL, 4), (12 * HOUR, 4), (12 * HOUR + 1, 1), (30 * 24 * HOUR, 1)):
            with self.subTest(since=since):
                self.ingest("n1", "alpha")
                self.rag.pending.hold("A", Hold(self.clock() - since, 3))
                self.store_error = StoreDown("still")
                self.assertEqual(self.embed_pending(mode=MODE_BATCH).failed, 1)
                self.assertEqual(self.rag.pending.held("A"), Hold(self.clock() + 2 ** (waits - 1) * POLL, waits, "StoreDown"))
                self.doCleanups()
                self.setUp()

    def test_after_a_hold_one_item_goes_first(self):
        for n in range(5):
            self.ingest(f"n{n}", f"word{n}")
            self.clock.advance(1)
        self.clock.advance(13 * HOUR)
        self.rag.pending.hold("A", Hold(self.clock(), 3))
        self.store_error = StoreDown("still")
        self.assertEqual(self.poll().overdue, EmbedReport(waiting=4, failed=1))
        self.assertEqual([texts for _, _, texts in self.paid], [("word0",)])
        self.assertEqual(self.rag.pending.held("A"), Hold(self.clock() + 8 * POLL, 4, "StoreDown"))
        self.store_error = None
        self.clock.advance(8 * POLL)
        self.assertEqual(self.poll().overdue, EmbedReport(items=4, chunks=4))
        self.assertEqual([texts for _, _, texts in self.paid][1:], [("word1",), ("word2", "word3", "word4")])
        self.clock.advance(POLL)
        self.assertEqual(self.poll().overdue, EmbedReport(items=1, chunks=1))


class RefusedFirstCases:
    """A job whose first items the store will not take: a poll gives a
    partition up after `most` failures in a row."""
    most = 5

    def setUp(self):
        super().setUp()
        self.rag.config = dataclasses.replace(self.rag.config, give_up_failures=self.most)

    def job_of(self, bad, good, error):
        for n in range(bad + good):
            key = f"bad{n}" if n < bad else f"good{n - bad}"
            if n < bad:
                self.unstorable[key] = error
            self.ingest(key, f"text of {key}")
            self.clock.advance(1)
        self.sweep()
        self.batch.complete("job-1")

    def waiting(self):
        return sorted(row.key for row in self.every_row())

    def paid_for(self, name, items):
        return {self.times_paid(f"text of {name}{n}") for n in range(items)}

    def test_they_do_not_keep_the_items_behind_them_out(self):
        for error in (ValueError("a key over the limit"), StoreDown("it does not say why")):
            for bad in (self.most - 1, self.most, self.most + 1, 4 * self.most):
                with self.subTest(error=type(error).__name__, bad=bad):
                    self.setUp()
                    self.job_of(bad, 5, error)
                    self.run_for(3)
                    self.assertEqual([key for key in self.waiting() if key.startswith("good")], [])
                    self.assertEqual(self.paid_for("good", 5), {1})
                    if isinstance(error, ValueError):
                        self.assertNotIn("job-1", self.job_ids())
                    else:
                        # Alone they cannot be told from a store that is down: their results wait at the vendor.
                        self.assertEqual(self.paid_for("bad", bad), {1})

    def test_one_refused_for_a_reason_of_its_own_leaves_the_job_with_the_poll_that_learns_it(self):
        self.job_of(2 * self.most, 3, ValueError("no"))
        polled = self.poll()
        # The write of all of them is the first of the failures.
        self.assertEqual((polled.stored, polled.retry, polled.released), (0, 1, self.most - 1))
        self.assertEqual(self.sink.total(metrics.ITEMS_RELEASED, code="ValueError"), self.most - 1)
        self.assertEqual(sorted(self.attempts().values()), [0] * (self.most + 4) + [1] * (self.most - 1))

    def test_a_store_that_is_down_costs_one_batch_whatever_the_size_of_the_job(self):
        self.store_error = StoreDown("no route")
        self.job_of(0, 23, None)
        self.run_for(12)
        self.assertEqual((self.vector_count(), self.job_ids(), set(self.attempts().values())), (0, ["job-1"], {0}))
        self.store_error = None
        reads, results = [], self.batch.results
        self.batch.results = lambda job, *, key: reads.append(job) or results(job, key=key)
        polled = self.poll()
        self.assertEqual((polled.stored, polled.completed, polled.retry, len(reads)), (23, 1, 0, 2))
        self.assertEqual((self.vector_count(), self.queue(), len(self.paid)), (23, {}, 1))

    def test_nothing_is_passed_over_where_nothing_failed_or_the_job_is_small(self):
        for turn in range(4):
            with self.subTest(turn=turn):
                self.setUp()
                self.clock.advance(turn * POLL)
                self.job_of(0, 23, None)
                reads, results = [], self.batch.results
                self.batch.results = lambda job, *, key: reads.append(job) or results(job, key=key)
                self.assertEqual((self.poll().stored, len(reads)), (23, 1))
                self.setUp()
                self.store_error = StoreDown("no route")
                self.clock.advance(turn * POLL)
                self.job_of(0, self.most, None)
                self.poll()
                self.store_error = None
                self.clock.advance(POLL)
                self.assertEqual(self.poll().stored, self.most)

    def test_what_was_passed_over_is_not_paid_for_again_when_the_rest_leaves_the_job(self):
        for turn in range(3):
            with self.subTest(turn=turn):
                self.setUp()
                self.clock.advance(turn * POLL)
                self.store_error = StoreDown("no route")
                self.job_of(0, 14, None)
                self.poll()
                self.store_error = None
                self.unstorable.update({f"good{n}": ValueError("no") for n in range(10, 14)})
                self.clock.advance(POLL)
                self.run_for(3)
                self.assertEqual((self.waiting(), self.paid_for("good", 10)), ([f"good{n}" for n in range(10, 14)], {1}))

    def test_an_item_still_refused_is_not_tried_twice_when_the_job_is_read_again(self):
        for turn in range(5):
            with self.subTest(turn=turn):
                self.setUp()
                self.clock.advance(turn * POLL)
                self.store_error = StoreDown("no route")
                self.job_of(0, 23, None)
                self.poll()
                self.store_error = None
                self.unstorable["good22"] = StoreDown("no")
                self.clock.advance(POLL)
                asked, upsert = [], self.vectors.upsert

                def noting(partition, kind, spec, rows):
                    asked.extend(row.key for row in rows if row.key == "good22")
                    return upsert(partition, kind, spec, rows)

                self.vectors.upsert = noting
                self.poll()
                self.assertEqual(len(asked), 2)  # with the others, then alone
                self.assertLessEqual(self.attempts()["good22"], 1)

    def test_an_item_whose_text_cannot_be_read_does_not_keep_its_job(self):
        self.job_of(0, 3, None)
        real = self.rag.text.chunks

        def failing(partition, kind, key):
            if key == "good1":
                raise ValueError("a row nothing can parse")
            return real(partition, kind, key)

        self.rag.text.chunks = failing
        polled = self.poll()
        self.assertEqual((polled.stored, polled.completed, polled.released, self.job_ids()), (2, 1, 1, []))
        self.assertEqual(self.attempts(), {"good1": 1})


class MemoryRetriesTest(OutageCases, SlowBatchCases, DirectAnswerCases, HoldCases, ScheduleCase):
    long_runs = True


class ContextualRetriesTest(OutageCases, SlowBatchCases, DirectAnswerCases, HoldCases, ScheduleCase):
    contextual = True
    long_runs = True


class MemoryRefusedFirstTest(RefusedFirstCases, ScheduleCase):
    pass


class ContextualRefusedFirstTest(RefusedFirstCases, ScheduleCase):
    contextual = True


class _Sqlite:
    def make_stores(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        db = Database(os.path.join(folder.name, "rag.db"))
        self.addCleanup(db.close)
        return SqlitePending(db, clock=self.clock), SqliteJobs(db)


class SqliteRetriesTest(_Sqlite, OutageCases, SlowBatchCases, DirectAnswerCases, HoldCases, ScheduleCase):
    long_runs = False


class SqliteRefusedFirstTest(_Sqlite, RefusedFirstCases, ScheduleCase):
    pass


class _Dynamo(DynamoCase):
    def make_stores(self):
        name = self.table()
        return DynamoPending(name, client=self.client, clock=self.clock), DynamoJobs(name, client=self.client)


class DynamoRetriesTest(OutageCases, SlowBatchCases, DirectAnswerCases, HoldCases, _Dynamo, ScheduleCase):
    long_runs = False


class DynamoRefusedFirstTest(RefusedFirstCases, _Dynamo, ScheduleCase):
    pass


if __name__ == "__main__":
    unittest.main()
