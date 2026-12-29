"""The write pipeline cut short at every step, and beside itself, on each
queue store: however it was interrupted, an item ends up in both indexes once.

A process that dies is a Killed raised inside one of its calls: nothing after
it runs. What follows is only what the schedule would do: sweeps and polls."""
import dataclasses
import itertools
import os
import tempfile
import threading
import unittest

from conformance.pending_store import at_once
from dynamo_queue_table import DynamoCase
from pipeline_case import HOUR, KIND, LATE, POLL, Killed, PipelineCase, chunk, kill, once, once_a_job_becomes

from encoding_library.adapters.dynamo_pending import DynamoJobs, DynamoPending
from encoding_library.adapters.sqlite_db import Database
from encoding_library.adapters.sqlite_pending import SqliteJobs, SqlitePending
from encoding_library.core import metrics
from encoding_library.core.config import MODE_BATCH, MODE_SYNC
from encoding_library.core.embed.protocol import BatchState, EmbeddingError
from encoding_library.core.pipeline.batch import SUBMIT_SECONDS, EmbedReport
from encoding_library.core.pipeline.ids import key_mark
from encoding_library.core.pipeline.stores import (
    PHASE_ENDED, PHASE_FILLING, PHASE_SUBMITTED, PHASE_SUBMITTING, STATE_FAILED, STATE_PENDING, STATE_SUBMITTED,
)

INTERVAL = 0.5 * HOUR


class FailureCases:
    with_records = True

    def setUp(self):
        super().setUp()
        self.ingest("n1", "alpha beta\n\ngamma delta")
        self.clock.advance(1)
        self.ingest("n2", "epsilon")
        self.clock.advance(1)

    # --- helpers -------------------------------------------------------------
    def killed(self, call):
        with self.assertRaises(Killed):
            call()

    def complete_all(self):
        for job_id in self.job_ids():
            if job_id in self.batch._jobs and self.batch._jobs[job_id]["state"] == BatchState.QUEUED:
                self.batch.complete(job_id)

    def rounds_until_done(self, most=5) -> int:
        """Runs the schedule (sweep, the vendor finishing, poll) until nothing waits; the rounds it took."""
        for n in range(most + 1):
            if not self.queue() and not self.job_ids():
                return n
            self.sweep()
            self.complete_all()
            self.clock.advance(INTERVAL)
            self.poll()
        self.fail(f"still waiting: {self.queue()} {self.job_ids()}")

    def assert_indexed_once(self, **chunks):
        self.assertEqual((self.queue(), self.job_ids()), ({}, []))
        self.assertEqual(self.vector_count(), sum(chunks.values()))
        for key, count in chunks.items():
            self.assertEqual(len(self.rag.text.chunks("A", KIND, key)), count)
            for n in range(count):
                self.assertIn(("A", KIND, key, n), self.vectors.stored)

    def jobs_paid(self):
        return len(self.batch.submitted) - len(self.batch.cancelled)

    # --- a sweep that dies ---------------------------------------------------
    def assert_nothing_left_there(self):
        """The job store is empty, and the vendor holds nothing of any job it was sent."""
        self.assertEqual(self.every_job(), [])
        self.assertEqual({job_id for job_id, job in self.batch._jobs.items() if job["inputs"]}, set())

    def test_killed_at_any_step_of_a_sweep(self):
        steps = {"put": lambda: self.rag.jobs, "mark_submitted": lambda: self.rag.pending, "chunks": lambda: self.rag.text,
                 "exists": lambda: self.records, "submit": lambda: self.batch, "change": lambda: self.rag.jobs,
                 "by_job": lambda: self.rag.pending}
        for name, before in itertools.product(steps, (True, False)):
            with self.subTest(at=name, before=before):
                self.setUp()
                once(steps[name](), name, kill, before=before)
                self.killed(self.sweep)
                self.assertLessEqual(self.rounds_until_done(), 5)
                self.assert_indexed_once(n1=2, n2=1)
                self.assert_nothing_left_there()
                self.assertLessEqual((len(self.batch.submitted), len(self.vendor.calls)), (2, 0))
                self.assertEqual(self.sink.total(metrics.ITEMS_PARKED), 0)

    def test_a_job_that_was_sent_and_not_recorded_is_found_by_its_name_and_deleted(self):
        once_a_job_becomes(PHASE_SUBMITTED, self.rag.jobs, kill)
        self.killed(self.sweep)
        self.assertEqual((self.job_ids(), len(self.batch.submitted)), (["job-1"], 1))
        (left,) = self.every_job()
        self.assertEqual((left.phase, dict(left.job.extra)), (PHASE_SUBMITTING, {"account": key_mark("job-1", "key-a")}))
        self.clock.advance(HOUR)
        polled = self.poll()
        self.assertEqual((polled.jobs, polled.running, polled.abandoned), (1, 1, 0))
        self.assertEqual((self.sweep().due, self.batch.discarded), (0, []))
        self.clock.advance(1)
        polled = self.poll()
        self.assertEqual((polled.jobs, polled.abandoned, polled.released), (1, 1, 2))
        self.assertEqual({row.key: row.attempts for row in self.every_row()}, {"n1": 1, "n2": 1})
        self.assertEqual(self.sink.total(metrics.ITEMS_RELEASED, code="interrupted"), 2)
        self.assertEqual(self.batch.discarded, ["job-1"])
        self.assert_nothing_left_there()

    def test_a_job_that_was_never_sent_is_forgotten_without_a_question(self):
        """Whatever the vendor would say: nothing of it can be there."""
        asked = []
        self.batch.discard = lambda job, *, key: asked.append(job.job_id) and False
        for name, before in (("mark_submitted", True), ("mark_submitted", False), ("by_job", True)):
            with self.subTest(at=name, before=before):
                self.setUp()
                self.batch.discard = lambda job, *, key: asked.append(job.job_id) and False
                if name == "by_job":
                    once_a_job_becomes(PHASE_SUBMITTING, self.rag.jobs, kill)
                else:
                    once(self.rag.pending, name, kill, before=before)
                self.killed(self.sweep)
                (left,) = self.every_job()
                self.assertEqual((left.phase, dict(left.job.extra), self.batch.submitted), (PHASE_FILLING, {}, []))
                self.clock.advance(SUBMIT_SECONDS + 1)
                polled = self.poll()
                self.assertEqual((polled.abandoned, polled.undiscarded, self.every_job(), asked), (1, 0, [], []))

    def test_a_deletion_while_a_job_is_filled_keeps_it_from_being_sent(self):
        def delete():
            report = self.rag.delete_partition("A", now=self.clock())
            self.assertEqual((report.jobs, report.undiscarded, self.every_job()), (1, 0, []))

        once_a_job_becomes(PHASE_SUBMITTING, self.rag.jobs, delete)
        self.assertEqual(self.sweep().submitted, 0)
        self.assertEqual((self.batch.submitted, self.queue(), self.every_job()), ([], {}, []))

    def test_a_job_store_that_is_away_before_the_submit_sends_nothing(self):
        def away():
            raise ConnectionError("down")

        once_a_job_becomes(PHASE_SUBMITTING, self.rag.jobs, away)
        self.assertEqual(self.sweep().failed, 2)
        self.assertEqual((self.batch.submitted, self.every_job(), self.queue()), ([], [], {(MODE_BATCH, STATE_PENDING): 2}))
        self.assertLessEqual(self.rounds_until_done(), 5)

    def test_an_item_that_ends_the_process_ends_up_alone_and_is_parked(self):
        """However many items share its job, the others are embedded."""
        for n in range(30):
            self.ingest(f"m{n}", f"word{n}")
        embed_job = self.batch.submit

        def submit(inputs, **kwargs):
            if any("alpha" in one.text for one in inputs):
                raise Killed()
            return embed_job(inputs, **kwargs)

        self.batch.submit = submit
        self.batch.limits = dataclasses.replace(self.batch.limits, max_inputs=100)
        self.rag.config = self.rag.config.with_overrides(batch_cutoff_hours=1000.0)
        for _ in range(3000):
            for call in (self.sweep, self.poll):
                try:
                    call()
                except Killed:
                    pass
            self.complete_all()
            self.clock.advance(HOUR)
            if self.sink.total(metrics.ITEMS_PARKED):
                break
        self.assertEqual(self.sink.total(metrics.ITEMS_PARKED, code="interrupted"), 1)
        self.poll()
        self.assert_indexed_once_but_failed(1)
        self.assertEqual(self.vector_count(), 31)

    def assert_indexed_once_but_failed(self, failed):
        self.assertEqual((self.job_ids(), sum(self.queue().values())), ([], failed))
        self.assertEqual({state for _, state in self.queue()}, {STATE_FAILED})

    def test_a_queue_that_fails_half_way_sends_nothing_and_gives_the_rows_back(self):
        real, calls = self.rag.pending.mark_submitted, []

        def throttled(items, job_id):
            calls.append(items)
            if len(calls) == 2:
                raise RuntimeError("throttled")
            return real(items, job_id)

        self.rag.pending.mark_submitted = throttled
        swept = self.sweep()
        self.assertEqual((swept.failed, swept.submitted), (2, 0))
        self.assertEqual((self.queue(), self.every_job()), ({(MODE_BATCH, STATE_PENDING): 2}, []))
        self.assertEqual({row.attempts for row in self.every_row()}, {0})
        self.assertEqual(self.batch.submitted, [])
        self.assertEqual(self.rounds_until_done(), 1)
        self.assert_indexed_once(n1=2, n2=1)

    def test_a_job_store_that_is_away_after_the_submit_stops_the_job_and_leaves_it_to_a_poll(self):
        def away():
            raise ConnectionError("down")

        once_a_job_becomes(PHASE_SUBMITTED, self.rag.jobs, away)
        self.assertEqual(self.sweep().failed, 2)
        self.assertEqual((self.batch.cancelled, self.job_ids()), (["job-1"], ["job-1"]))
        self.assertLessEqual(self.rounds_until_done(), 5)
        self.assert_indexed_once(n1=2, n2=1)
        self.assert_nothing_left_there()

    def test_a_submit_whose_answer_is_lost_leaves_the_rows_and_its_name(self):
        """The vendor may have the job: it is looked for, and the rows wait for no one."""
        lost = EmbeddingError("unavailable", retriable=True)
        lost.unsure = True
        for error, unsure in ((lost, True), (OSError("reset"), True), (EmbeddingError("rate_limited", retriable=True), False)):
            with self.subTest(error=type(error).__name__, unsure=unsure):
                def answer_lost():
                    raise error

                once(self.batch, "submit", answer_lost, before=not unsure)
                self.assertEqual(self.sweep().failed, 2)
                self.assertEqual((self.queue(), self.job_ids()), ({(MODE_BATCH, STATE_PENDING): 2}, []))
                self.assertEqual({row.attempts for row in self.every_row()}, {0})
                self.assertEqual(self.ended_ids(), ["job-1"] if unsure else [])
                self.assertLessEqual(self.rounds_until_done(), 5)
                self.assert_indexed_once(n1=2, n2=1)
                self.clock.advance(2 * HOUR)
                self.poll()
                self.assert_nothing_left_there()
                self.setUp()

    def test_a_partition_deleted_while_its_job_is_sent_leaves_nothing_there(self):
        for before in (True, False):
            with self.subTest(before=before):
                self.setUp()
                once(self.batch, "submit", lambda: self.rag.delete_partition(
                    "A", target=self.targets["A"], now=self.clock()), before=before)
                swept = self.sweep()
                self.assertEqual((swept.submitted, swept.dropped, self.queue()), (0, 2, {}))
                self.clock.advance(1.5 * HOUR)
                self.poll()
                self.assert_nothing_left_there()

    def test_one_deleted_before_a_submit_that_ends_its_process_is_not_forgotten(self):
        """Nothing is there yet when the deletion asks, so its answer is not the last word."""
        submit, reports = self.batch.submit, []

        def deleted_then_killed(inputs, **kwargs):
            reports.append(self.rag.delete_partition("A", target=self.targets["A"], now=self.clock()))
            submit(inputs, **kwargs)
            raise Killed()

        self.batch.submit = deleted_then_killed
        self.killed(self.sweep)
        self.assertEqual([(report.jobs, report.undiscarded) for report in reports], [(1, 1)])
        self.clock.advance(1.5 * HOUR)
        self.poll()
        self.assertEqual(self.batch.discarded, ["job-1"])
        self.assert_nothing_left_there()

    def test_a_job_taken_back_late_is_kept_until_its_vendor_has_deleted_it(self):
        discard, refused = self.batch.discard, []

        def refusing(job, *, key):
            if job.answered and not refused:
                refused.append(job.job_id)
                return False
            return discard(job, key=key)

        def later():
            self.clock.advance(1.1 * HOUR)
            self.poll()

        self.batch.discard = refusing
        once(self.batch, "submit", later)
        self.assertEqual(self.sweep().submitted, 0)
        self.assertEqual((refused, self.ended_ids()), (["job-1"], ["job-1"]))
        self.clock.advance(HOUR)
        self.poll()
        self.assertIn("job-1", self.batch.discarded)
        self.assertNotIn("job-1", self.ended_ids())

    def test_a_sweep_that_slept_through_its_hour_takes_its_job_back(self):
        """A poll has taken it for a dead one meanwhile, and another sweep has sent the rows again."""
        def later():
            self.clock.advance(1.1 * HOUR)
            self.poll()
            self.clock.advance(POLL)
            self.sweep()

        once(self.batch, "submit", later)
        swept = self.sweep()
        self.assertEqual((swept.submitted, swept.dropped), (0, 2))
        self.assertLessEqual(self.rounds_until_done(), 2)
        self.assert_indexed_once(n1=2, n2=1)
        self.assert_nothing_left_there()

    # --- a poll that dies ----------------------------------------------------
    def flying(self):
        self.sweep()
        self.batch.complete("job-1")

    def test_killed_after_the_vectors_are_stored_before_the_row_is_closed(self):
        self.flying()
        once(self.rag.pending, "settle", kill)
        self.killed(self.poll)
        self.assertEqual((self.queue(), self.job_ids()), ({(MODE_BATCH, STATE_SUBMITTED): 2}, ["job-1"]))
        self.assertEqual(self.batch.discarded, [])
        polled = self.poll()
        self.assertEqual((polled.stored, polled.retry), (0, 1))
        self.clock.advance(POLL)
        self.assertEqual(self.poll().stored, 2)
        self.assert_indexed_once(n1=2, n2=1)
        self.assertEqual((self.jobs_paid(), self.vendor.calls, len(self.usage)), (1, [], 1))

    def test_killed_after_the_rows_are_closed_before_the_job_is_finished(self):
        for step in ("release", "end"):
            with self.subTest(before=step):
                self.flying()
                if step == "release":
                    once(self.rag.pending, step, kill)
                else:
                    self.at_the_end(kill)
                self.killed(self.poll)
                self.assertEqual((self.queue(), self.job_ids(), self.usage), ({}, ["job-1"], []))
                self.clock.advance(POLL)
                polled = self.poll()
                self.assertEqual((polled.completed, polled.stored), (1, 0))
                self.assert_indexed_once(n1=2, n2=1)
                self.assertEqual((len(self.usage), self.batch.discarded), (1, ["job-1"]))
                self.setUp()

    def at_the_end(self, act):
        """The next call that ends a job runs `act` first."""
        change = self.rag.jobs.change

        def ending(row, new):
            if new.phase == PHASE_ENDED:
                self.rag.jobs.change = change
                act()
            return change(row, new)

        self.rag.jobs.change = ending

    def test_killed_before_the_discard_leaves_it_to_the_next_poll(self):
        self.flying()
        once(self.batch, "discard", kill)
        self.killed(self.poll)
        self.assert_indexed_once(n1=2, n2=1)
        self.assertEqual((self.ended_ids(), self.batch.discarded), (["job-1"], []))
        polled = self.poll()
        self.assertEqual((polled.jobs, polled.undiscarded), (0, 0))
        self.assertEqual((self.jobs_paid(), len(self.vectors.written), self.batch.discarded), (1, 3, ["job-1"]))
        self.assert_nothing_left_there()

    def test_a_job_that_ends_every_process_that_reads_it_is_given_up(self):
        """Its items are embedded another way, and each try waits longer than the one before."""
        self.flying()
        read = []

        def results(job, *, key):
            read.append(self.clock())
            raise Killed()

        self.batch.results = results
        for _ in range(200):
            self.clock.advance(HOUR / 6)
            try:
                self.poll()
            except Killed:
                continue
            if not self.job_ids():
                break
        self.assertEqual(len(read), self.rag.config.max_attempts)
        waits = [b - a for a, b in zip(read, read[1:])]
        self.assertEqual(waits, sorted(waits))
        self.assertEqual((waits[0], waits[-1]), (POLL, HOUR))
        self.assert_indexed_once(n1=2, n2=1)
        self.assert_nothing_left_there()
        self.assertEqual(self.sink.total(metrics.ITEMS_RELEASED, code="interrupted"), 2)

    def test_killed_between_abandoning_a_job_and_embedding_its_items(self):
        self.sweep()
        self.clock.advance(LATE)
        once(self.vendor, "embed", kill)
        self.killed(self.poll)
        self.assertEqual((self.queue(), self.job_ids()), ({(MODE_BATCH, STATE_PENDING): 2}, []))
        self.clock.advance(POLL)
        self.assertEqual(self.poll().overdue, EmbedReport(items=2, chunks=3))
        self.assert_indexed_once(n1=2, n2=1)

    def test_killed_half_way_through_forgetting_an_item(self):
        self.flying()
        self.records.remove("A", KIND, "n1")
        once(self.rag.text, "remove", kill)
        self.killed(self.poll)
        self.clock.advance(POLL)
        self.assertEqual(self.poll().dropped, 1)
        self.assertEqual(self.rag.text.chunks("A", KIND, "n1"), [])
        self.assert_indexed_once(n2=1)

    # --- a save or a synchronous pass that dies ------------------------------
    def test_a_synchronous_save_killed_in_the_vendors_call_is_taken_up_by_the_worker(self):
        once(self.vendor, "embed", kill)
        self.killed(lambda: self.ingest("s1", "zeta", mode=MODE_SYNC))
        self.assertEqual(self.keyword("zeta"), ["s1"])
        self.clock.advance(POLL)
        self.assertEqual(self.embed_pending(), EmbedReport(items=1, chunks=1))
        self.rounds_until_done()
        self.assert_indexed_once(n1=2, n2=1, s1=1)

    def test_a_synchronous_pass_killed_before_the_row_is_closed_finds_its_vectors_and_pays_once(self):
        self.vendor.online = False
        self.ingest("s1", "zeta", mode=MODE_SYNC)
        self.vendor.online = True
        once(self.rag.pending, "settle", kill)
        self.killed(self.embed_pending)
        self.clock.advance(POLL)
        self.assertEqual(self.embed_pending(), EmbedReport(dropped=1))
        self.assertEqual(self.vendor.calls, [(1, "document")])
        self.rounds_until_done()
        self.assert_indexed_once(n1=2, n2=1, s1=1)

    def test_a_save_killed_before_it_is_queued_is_completed_by_the_same_save(self):
        once(self.rag.pending, "upsert", kill)
        self.killed(lambda: self.ingest("n3", "zeta"))
        self.assertEqual(self.keyword("zeta"), ["n3"])
        self.assertEqual(self.queue(), {(MODE_BATCH, STATE_PENDING): 2})
        self.assertTrue(self.ingest("n3", "zeta").queued)
        self.rounds_until_done()
        self.assert_indexed_once(n1=2, n2=1, n3=1)

    # --- two at a time -------------------------------------------------------
    def test_two_sweeps_that_took_the_same_rows(self):
        once(self.rag.pending, "due", self.sweep, before=False)
        outer = self.sweep()
        self.assertEqual((outer.submitted, outer.dropped, outer.jobs), (0, 2, 0))
        self.assertEqual((len(self.batch.submitted), len(self.job_ids())), (1, 1))
        self.assertEqual(self.rounds_until_done(), 1)
        self.assert_indexed_once(n1=2, n2=1)
        self.assertEqual((self.jobs_paid(), len(self.usage)), (1, 1))
        self.assert_nothing_left_there()

    def test_a_sweep_that_lost_some_of_its_rows_keeps_the_job_for_the_others(self):
        once(self.rag.pending, "due",
             lambda: self.rag.pending.mark_submitted(self.rag.pending.due(MODE_BATCH, "A", 1), "job-9"), before=False)
        swept = self.sweep()
        self.assertEqual((swept.submitted, swept.dropped, swept.jobs), (1, 1, 1))
        self.batch.complete("job-1")
        self.assertEqual(self.poll().stored, 1)
        self.assertEqual(self.rows(), [("n1", 1, STATE_SUBMITTED)])

    def test_two_polls_of_the_same_job(self):
        for step in ("status", "results", "end"):
            with self.subTest(at=step):
                self.flying()
                if step == "end":
                    self.at_the_end(self.poll)
                else:
                    once(self.batch, step, self.poll)
                self.assertEqual(self.poll().completed, 0 if step == "status" else 1)
                self.assert_indexed_once(n1=2, n2=1)
                self.assertEqual((len(self.usage), self.batch.discarded), (1, ["job-1"]))
                self.assertEqual(self.sink.total(metrics.BATCH_JOBS, state="completed"), 1)
                self.assertEqual((self.jobs_paid(), self.vendor.calls), (1, []))
                self.setUp()

    def test_a_poll_beside_a_poll_that_abandons_the_job(self):
        self.flying()
        self.clock.advance(LATE)
        once(self.batch, "results", lambda: self.rag.pending.release("job-1", "A"))
        self.assertEqual(self.poll().stored, 2)
        self.assert_indexed_once(n1=2, n2=1)

    def test_a_job_put_while_the_poll_runs_is_not_taken_for_a_lost_one(self):
        self.clock.advance(LATE)
        once(self.rag.pending, "overdue", self.sweep)
        polled = self.poll()
        self.assertEqual((polled.jobs, polled.released, polled.overdue), (0, 0, EmbedReport()))
        self.assertEqual((self.queue(), self.job_ids()), ({(MODE_BATCH, STATE_SUBMITTED): 2}, ["job-1"]))
        self.batch.complete("job-1")
        self.assertEqual(self.poll().stored, 2)
        self.assertEqual(self.vendor.calls, [])

    # --- stores that do not agree --------------------------------------------
    def test_a_job_with_no_rows_is_read_once_and_forgotten(self):
        self.flying()
        self.rag.pending.cancel("A", KIND, "n1")
        self.rag.pending.cancel("A", KIND, "n2")
        polled = self.poll()
        self.assertEqual((polled.completed, polled.stored, polled.released), (1, 0, 0))
        self.assertEqual((self.job_ids(), self.vectors.written, self.batch.discarded), ([], [], ["job-1"]))

    def test_a_job_with_no_rows_that_never_ends_is_abandoned_at_the_cutoff(self):
        def broken(job, *, key):
            raise KeyError("no such job")

        for status in (None, broken):
            with self.subTest(answers=status is None):
                self.sweep()
                self.rag.pending.cancel("A", KIND, "n1")
                self.rag.pending.cancel("A", KIND, "n2")
                if status is not None:
                    self.batch.status = status
                self.clock.advance(11 * HOUR)
                self.poll()
                self.assertEqual(self.job_ids(), ["job-1"])
                self.clock.advance(2.5 * HOUR)
                self.assertEqual(self.poll().abandoned, 1)
                self.assertEqual((self.job_ids(), self.vendor.calls), ([], []))
                self.setUp()

    def test_rows_naming_a_job_nobody_knows_are_embedded_at_the_cutoff(self):
        self.sweep()
        self.assertTrue(self.rag.jobs.finish("job-1", "A"))
        self.clock.advance(11 * HOUR)
        self.assertEqual(self.sweep().due, 0)
        self.assertEqual(self.poll().overdue, EmbedReport())
        self.assertEqual(self.queue(), {(MODE_BATCH, STATE_SUBMITTED): 2})
        self.clock.advance(2 * HOUR)
        polled = self.poll()
        self.assertEqual((polled.released, polled.overdue), (2, EmbedReport(items=2, chunks=3)))
        self.assert_indexed_once(n1=2, n2=1)
        self.assertEqual(self.vendor.calls, [(3, "document")])

    def test_those_rows_wait_for_a_target_and_not_for_the_job(self):
        self.sweep()
        self.rag.jobs.finish("job-1", "A")
        target = self.targets.pop("A")
        self.clock.advance(LATE)
        self.assertEqual(self.poll().overdue, EmbedReport(passed_over=1))
        self.assertEqual(self.queue(), {(MODE_BATCH, STATE_SUBMITTED): 2})
        self.targets["A"] = target
        self.assertEqual(self.rounds_until_done(), 1)
        self.assert_indexed_once(n1=2, n2=1)

    # --- an item whose batch line fails every time ---------------------------
    def always_failing(self, refused_everywhere):
        """n1 fails in every batch, and in every synchronous call too when `refused_everywhere`."""
        self.batch.errors = {chunk("A", KIND, "n1", 1, 1)}
        working = self.vendor.embed

        def embed(texts, **kwargs):
            if refused_everywhere and "alpha beta" in texts:
                raise EmbeddingError("bad_request")
            return working(texts, **kwargs)

        self.vendor.embed = embed

    def schedule(self, hours):
        """A sweep every half hour, a poll every ten minutes; the overdue passes that did something."""
        passes = []
        for tick in range(int(hours * 6)):
            if tick % 3 == 0:
                self.sweep()
                self.complete_all()
            passes.append(self.poll().overdue)
            self.clock.advance(HOUR / 6)
        return [p for p in passes if p != EmbedReport()]

    def released_by(self, code):
        return self.sink.total(metrics.ITEMS_RELEASED, vendor="hash", code=code)

    def test_an_item_that_fails_in_every_batch_is_seen_at_once_and_embedded_at_the_cutoff(self):
        self.always_failing(refused_everywhere=False)
        self.assertEqual(self.schedule(1), [])
        self.assertEqual(self.released_by("result_failed"), 2)
        self.assertEqual(self.rows(), [("n1", 1, STATE_PENDING)])
        self.assertEqual(self.schedule(12), [EmbedReport(items=1, chunks=2)])
        self.assert_indexed_once(n1=2, n2=1)
        self.assertEqual(self.released_by("result_failed"), len(self.batch.submitted))

    def test_one_that_no_call_takes_is_parked_with_its_code_and_holds_nobody_back(self):
        self.always_failing(refused_everywhere=True)
        self.assertEqual(self.schedule(11), [])
        self.assertEqual(self.sink.total(metrics.ADAPTER_ERRORS, adapter="pipeline", operation="embed"), 0)
        self.assertEqual(self.schedule(24)[-1], EmbedReport(failed=1, parked=1))
        self.assertEqual((self.rows(), self.queue()), ([], {(MODE_SYNC, STATE_FAILED): 1}))
        self.assertEqual(self.sink.total(metrics.ITEMS_PARKED, kind=KIND, code="bad_request"), 1)
        self.assertEqual(self.sink.observations[(metrics.PENDING_ITEMS, (("mode", "sync"), ("state", "failed")))][-1], 1)
        self.assertEqual(self.keyword("alpha"), ["n1"])
        self.ingest("n3", "eta")
        self.schedule(1)
        self.assertEqual(self.semantic("eta"), ["n3"])

    def test_a_listing_that_trails_the_release_does_not_send_it_into_another_batch(self):
        self.always_failing(refused_everywhere=False)
        self.clock.advance(12.5 * HOUR)
        self.sweep()
        self.batch.complete("job-1")
        listing = self.rag.pending.overdue(self.clock(), "A", 10)
        self.assertEqual([row.state for row in listing], [STATE_SUBMITTED] * 2)
        self.rag.pending.overdue = lambda before, partition, limit, *, now: listing
        polled = self.poll()
        self.assertEqual((polled.stored, polled.released, polled.overdue), (1, 1, EmbedReport(items=1, chunks=2)))
        del self.rag.pending.overdue
        self.assert_indexed_once(n1=2, n2=1)


class RacingCases:
    """Sweeps and polls on threads of their own, against a store several processes share."""

    def test_racing_sweeps_and_polls_index_every_item_once(self):
        lock = threading.Lock()
        submit = self.batch.submit

        def one_at_a_time(inputs, *, spec, key, job_id):
            with lock:
                job = submit(inputs, spec=spec, key=key, job_id=job_id)
                self.batch.complete(job.job_id)
                return job

        self.batch.submit = one_at_a_time
        for n in range(30):
            self.ingest(f"r{n}", f"word{n} one\n\nword{n} two")
        for _ in range(3):
            out = at_once([self.sweep, self.poll, self.sweep, self.poll])
            self.assertEqual([o for o in out if isinstance(o, Exception)], [])
        self.rounds_until_done()
        self.assert_indexed_once(n1=2, n2=1, **{f"r{n}": 2 for n in range(30)})
        self.assertEqual(self.sink.total(metrics.BATCH_JOBS, state="completed"), len(self.usage))


class MemoryFailuresTest(FailureCases, PipelineCase):
    pass


class ContextualFailuresTest(FailureCases, PipelineCase):
    contextual = True


class SqliteFailuresTest(RacingCases, FailureCases, PipelineCase):
    def make_stores(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        db = Database(os.path.join(folder.name, "rag.db"))
        self.addCleanup(db.close)
        return SqlitePending(db, clock=self.clock), SqliteJobs(db)


class DynamoFailuresTest(RacingCases, FailureCases, DynamoCase, PipelineCase):
    def make_stores(self):
        name = self.table()
        return DynamoPending(name, client=self.client, clock=self.clock), DynamoJobs(name, client=self.client)


if __name__ == "__main__":
    unittest.main()
