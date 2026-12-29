"""Items the customer does not allow to be embedded: found by their words,
never sent to a vendor, never stored as vectors, whenever the answer changed
and also while it cannot be read."""
import dataclasses
import os
import tempfile
import unittest

from dynamo_queue_table import DynamoCase
from pipeline_case import LARGE, LATE, POLL, SMALL, PipelineCase, ScheduleCase, chunk, once

from encoding_library.adapters.dynamo_pending import DynamoJobs, DynamoPending
from encoding_library.adapters.sqlite_db import Database
from encoding_library.adapters.sqlite_pending import SqliteJobs, SqlitePending
from encoding_library.core import metrics
from encoding_library.core.config import MODE_BATCH, MODE_SYNC, RagConfig
from encoding_library.core.embed.protocol import EmbeddingError
from encoding_library.core.pipeline.batch import EmbedReport
from encoding_library.core.pipeline.ingest import DeleteReport, IngestReport, MissingReport, PermissionUnknown
from encoding_library.core.pipeline.stores import STATE_FAILED, STATE_PENDING, STATE_SUBMITTED
from encoding_library.core.rag import Rag, UnknownKind, embed_everything
from encoding_library.core.registry import UnknownModel
from encoding_library.core.types import Chunk, Doc, EmbedTarget

CHAT, MEMORY = "chat", "memory"


class Unreadable(Exception):
    pass


class ConsentCase(ScheduleCase):
    """`self.answers` are the customers' settings: (partition, kind) -> the
    hook's answer, True where none is given; an exception is raised."""

    def setUp(self):
        self.answers: dict = {}
        self.asked: list[tuple[str, str]] = []
        super().setUp()

    def make_rag(self, **overrides):
        rag = super().make_rag(**{"may_embed": self.may_embed, **overrides})
        rag.register_kind(CHAT)
        return rag

    def may_embed(self, partition, kind):
        self.asked.append((partition, kind))
        answer = self.answers.get((partition, kind), True)
        if isinstance(answer, Exception):
            raise answer
        return answer

    def chats(self, answer):
        self.answers[("A", CHAT)] = answer

    def refused(self, kind=CHAT):
        return self.sink.total(metrics.EMBED_NOT_ALLOWED, kind=kind)

    def assert_words_only(self, *words):
        """The chats are found by these words, and nothing of them was stored as a vector."""
        for word in words:
            self.assertEqual(len(self.keyword(word)), 1, word)
        self.assertEqual(self.rag.vectors.count("A", SMALL, CHAT), 0)
        self.assertEqual([w for w in self.vectors.written if w[1] == CHAT], [])

    def sent(self):
        return [text for _, _, texts in self.paid for text in texts]


class ConsentCases:
    # --- each place that sends or stores -------------------------------------
    def test_a_save_that_is_not_allowed_is_found_by_its_words_and_sent_nowhere(self):
        self.chats(False)
        for mode in (MODE_BATCH, MODE_SYNC):
            with self.subTest(mode=mode):
                self.asked.clear()
                report = self.ingest(f"c-{mode}", f"alpha{mode} words", kind=CHAT, mode=mode)
                self.assertEqual(report, IngestReport(chunks=1, not_allowed=True))
                self.assertEqual(self.asked, [("A", CHAT)])
        self.assertEqual((self.queue(), self.sent(), self.refused()), ({}, [], 2))
        self.assert_words_only("alphabatch", "alphasync")

    def test_such_a_save_closes_the_row_an_earlier_version_left(self):
        self.ingest("c1", "first", kind=CHAT)
        self.chats(False)
        self.ingest("c1", "second", 2, kind=CHAT)
        self.assertEqual(self.queue(), {})
        self.assertEqual(self.keyword("second"), ["c1"])

    def test_withdrawn_between_the_save_and_the_sweep(self):
        for n in range(3):
            self.ingest(f"c{n}", f"alpha{n}", kind=CHAT)
        self.ingest("n1", "beta", kind=MEMORY)
        self.chats(False)
        swept = self.sweep()
        self.assertEqual((swept.due, swept.submitted, swept.not_allowed, swept.waiting), (4, 1, 3, 0))
        self.assertEqual(self.sent(), ["beta"])
        self.assertEqual((self.queue(), self.refused()), ({(MODE_BATCH, STATE_SUBMITTED): 1}, 3))
        self.assert_words_only("alpha0", "alpha1", "alpha2")

    def test_withdrawn_between_the_sweep_and_the_poll(self):
        self.ingest("c1", "alpha one\n\nalpha two", kind=CHAT)
        self.ingest("n1", "beta", kind=MEMORY)
        self.sweep()
        self.batch.complete("job-1")
        self.chats(False)
        polled = self.poll()
        self.assertEqual((polled.completed, polled.stored, polled.not_allowed, polled.released), (1, 1, 1, 0))
        self.assertEqual({w[3] for w in self.vectors.written}, {"n1"})
        self.assertEqual((self.queue(), self.job_ids(), self.batch.discarded), ({}, [], ["job-1"]))
        self.assertEqual((self.refused(), len(self.usage)), (1, 1))
        self.assertEqual(self.keyword("two"), ["c1"])
        self.run_for(24)
        self.assert_words_only("two")
        self.assertEqual(len(self.paid), 1)

    def test_withdrawn_when_every_item_of_the_job_is_one(self):
        self.ingest("c1", "alpha", kind=CHAT)
        self.sweep()
        self.batch.complete("job-1")
        self.chats(False)
        self.assertEqual((self.poll().completed, self.queue(), self.batch.discarded), (1, {}, ["job-1"]))
        self.assert_words_only("alpha")

    def test_withdrawn_before_the_synchronous_worker(self):
        self.vendor.online = False
        self.ingest("c1", "alpha", kind=CHAT, mode=MODE_SYNC)
        self.ingest("n1", "beta", kind=MEMORY, mode=MODE_SYNC)
        self.vendor.online = True
        self.chats(False)
        self.assertEqual(self.embed_pending(), EmbedReport(items=1, chunks=1, not_allowed=1))
        self.assertEqual((self.sent(), self.queue(), self.refused()), (["beta"], {}, 1))
        self.assert_words_only("alpha")

    def test_withdrawn_before_the_cutoff(self):
        self.ingest("c1", "alpha", kind=CHAT)
        self.sweep()
        self.batch.refuse_keys = {"key-a"}
        self.ingest("c2", "gamma", kind=CHAT)
        self.clock.advance(LATE)
        self.chats(False)
        polled = self.poll()
        self.assertEqual((polled.abandoned, polled.overdue), (1, EmbedReport(not_allowed=2)))
        self.assertEqual((self.sent(), self.queue()), (["alpha"], {}))
        self.assert_words_only("alpha", "gamma")

    def test_withdrawn_when_only_a_synchronous_call_could_embed_it(self):
        self.rag.config = dataclasses.replace(self.rag.config, embed_pass_chunks=1)
        for n in range(3):
            self.ingest(f"c{n}", f"alpha{n}", kind=CHAT)
            self.clock.advance(1)
        self.batch.short = {chunk("A", CHAT, f"c{n}", 1, 0) for n in range(3)}
        self.sweep()
        self.batch.complete("job-1")
        self.assertEqual(self.poll().overdue.items, 1)
        self.assertEqual(self.queue(), {(MODE_SYNC, STATE_PENDING): 2})
        self.chats(False)
        self.clock.advance(POLL)
        self.assertEqual(self.embed_pending(), EmbedReport(not_allowed=2))
        self.assertEqual([self.times_paid(f"alpha{n}") for n in range(3)], [2, 1, 1])
        self.assertEqual(self.queue(), {})

    def test_a_vendor_without_a_batch_endpoint(self):
        self.vendor.batch = None
        self.ingest("c1", "alpha", kind=CHAT)
        self.ingest("n1", "beta", kind=MEMORY)
        self.chats(False)
        swept = self.sweep()
        self.assertEqual((swept.stored, swept.not_allowed, self.sent()), (1, 1, ["beta"]))
        self.assert_words_only("alpha")

    def test_an_item_too_large_for_a_job(self):
        self.batch.limits = dataclasses.replace(self.batch.limits, max_inputs=1)
        self.ingest("c1", "alpha one\n\nalpha two", kind=CHAT)
        self.chats(False)
        swept = self.sweep()
        self.assertEqual((swept.oversize, swept.not_allowed, self.sent()), (0, 1, []))

    def test_vectors_that_exist_are_left_alone(self):
        self.ingest("c1", "alpha", kind=CHAT, mode=MODE_SYNC)
        self.chats(False)
        self.ingest("c1", "alpha changed", 2, kind=CHAT, mode=MODE_SYNC)
        self.run_for(1)
        self.assertEqual(self.rag.vectors.count("A", SMALL, CHAT), 1)
        self.assertEqual({w[4] for w in self.vectors.written}, {1})

    def test_one_customers_answer_is_not_anothers(self):
        self.targets["B"] = EmbedTarget(SMALL.id, "key-b")
        self.chats(False)
        for partition in ("A", "B"):
            self.ingest("c1", "alpha", kind=CHAT, partition=partition)
        self.sweep()
        self.batch.complete("job-1")
        self.poll()
        self.assertEqual((self.vector_count("A"), self.vector_count("B")), (0, 1))

    def test_withdrawn_while_a_synchronous_save_queues_its_row(self):
        """Its vectors were deleted before the row was there to be taken away: nothing else would stop the save."""
        def wipe():
            self.chats(False)
            self.rag.delete_vectors("A", CHAT)

        once(self.rag.pending, "upsert", wipe)
        report = self.ingest("c1", "alpha", kind=CHAT, mode=MODE_SYNC)
        self.assertEqual(report, IngestReport(chunks=1, not_allowed=True))
        self.assertEqual((self.vendor.calls, self.vectors.written, self.queue(), self.refused()), ([], [], {}, 1))
        self.assertEqual(self.keyword("alpha"), ["c1"])

    def test_an_answer_that_cannot_be_read_again_leaves_the_save_queued(self):
        once(self.rag.pending, "upsert", lambda: self.chats(Unreadable("x")))
        self.assertEqual(self.ingest("c1", "alpha", kind=CHAT, mode=MODE_SYNC), IngestReport(chunks=1, queued=True))
        self.assertEqual((self.vendor.calls, self.queue()), ([], {(MODE_SYNC, STATE_PENDING): 1}))

    # --- how it is asked -----------------------------------------------------
    def test_a_save_asks_before_it_queues_and_once_more_before_it_embeds(self):
        for mode, times in ((MODE_BATCH, 1), (MODE_SYNC, 2)):
            self.asked.clear()
            self.ingest(f"c-{mode}", "alpha", kind=CHAT, mode=mode)
            self.assertEqual(self.asked, [("A", CHAT)] * times)

    def test_each_call_asks_once_for_a_customer_and_kind(self):
        self.batch.limits = dataclasses.replace(self.batch.limits, max_inputs=2)
        for n in range(7):
            self.ingest(f"c{n}", f"alpha{n}", kind=CHAT)
            self.ingest(f"n{n}", f"beta{n}", kind=MEMORY)
        self.asked.clear()
        self.assertGreater(self.sweep().jobs, 3)
        self.assertEqual(sorted(self.asked), [("A", CHAT), ("A", MEMORY)])
        self.asked.clear()
        for job_id in self.job_ids():
            self.batch.complete(job_id)
        self.batch.errors = {chunk("A", CHAT, "c1", 1, 0)}
        self.assertEqual(self.poll().stored, 13)
        self.assertEqual(sorted(self.asked), [("A", CHAT), ("A", MEMORY)])
        self.asked.clear()
        self.clock.advance(LATE)
        self.poll()
        self.assertEqual(self.asked, [("A", CHAT)])

    def test_only_a_yes_is_a_yes(self):
        for answer in (None, 1, "true", "no", 0, "", {}):
            with self.subTest(answer=answer):
                self.chats(answer)
                self.assertTrue(self.ingest("c1", "alpha", kind=CHAT, mode=MODE_SYNC).queued)
                self.embed_pending()
                self.sweep()
                self.assertEqual((self.sent(), self.queue()), ([], {(MODE_SYNC, STATE_PENDING): 1}))
                self.setUp()

    def test_a_row_queued_after_the_answer_waits_for_the_next_one(self):
        self.ingest("c1", "alpha", kind=CHAT)
        self.chats(False)
        now = self.clock()
        self.clock.advance(5)
        self.ingest("n1", "beta", kind=MEMORY)
        self.answers[("A", CHAT)] = True
        self.ingest("c2", "gamma", kind=CHAT)
        self.chats(False)
        swept = self.rag.sweep(targets=self.target_of, now=now)
        self.assertEqual(swept.not_allowed, 1)
        self.assertEqual(self.rag.pending.get("A", CHAT, "c1"), None)
        self.assertEqual(self.rag.pending.get("A", CHAT, "c2").state, STATE_PENDING)

    # --- an answer that cannot be read ---------------------------------------
    def test_an_unreadable_answer_for_a_day_sends_and_loses_nothing(self):
        self.ingest("flying", "one batch", kind=CHAT)
        self.sweep()
        self.ingest("queued", "two batch", kind=CHAT)
        self.vendor.online = False
        self.ingest("synced", "three sync", kind=CHAT, mode=MODE_SYNC)
        self.vendor.online = True
        self.chats(Unreadable("the table is away"))
        self.asked.clear()

        def saves(tick):
            if tick == 40:
                self.assertTrue(self.ingest("late-batch", "four batch", kind=CHAT).queued)
                self.assertTrue(self.ingest("late-sync", "five sync", kind=CHAT, mode=MODE_SYNC).queued)

        self.run_for(24, each=saves)
        self.assertEqual(self.sent(), ["one batch"])
        self.assertEqual([w for w in self.vectors.written if w[1] == CHAT], [])
        self.assertEqual(sum(self.queue().values()), 5)
        self.assertEqual(set(self.attempts().values()), {0})
        self.assertEqual((self.batch.cancelled, self.batch.discarded, self.refused()), ([], [], 0))
        # Once a poll for the finished job; the waiting rows ask less and less often.
        self.assertLess(len(self.asked), 144 + 80)
        for word in ("one", "two", "three", "four", "five"):
            self.assertEqual(len(self.keyword(word)), 1)

        self.chats(True)
        self.run_for(4)
        self.assertEqual((self.queue(), self.job_ids()), ({}, []))
        self.assertEqual({w[3] for w in self.vectors.written}, {"flying", "queued", "synced", "late-batch", "late-sync"})
        self.assertEqual(sorted(self.sent()), sorted(["one batch", "two batch", "three sync", "four batch", "five sync"]))
        self.assertIsNone(self.rag.pending.held("A"))

    def test_a_no_after_the_day_closes_what_waited(self):
        self.ingest("flying", "one", kind=CHAT)
        self.sweep()
        self.ingest("queued", "two", kind=CHAT)
        self.chats(Unreadable("away"))
        self.run_for(24)
        self.chats(False)
        self.run_for(3)
        self.assertEqual((self.queue(), self.job_ids(), self.sent(), self.refused()), ({}, [], ["one"], 2))
        self.assert_words_only("one", "two")

    def test_an_unreadable_answer_for_one_kind_does_not_stop_the_others(self):
        self.chats(Unreadable("away"))
        for n in range(3):
            self.ingest(f"c{n}", f"alpha{n}", kind=CHAT)
            self.ingest(f"n{n}", f"beta{n}", kind=MEMORY)
        self.run_for(6)
        self.assertEqual({w[3] for w in self.vectors.written}, {"n0", "n1", "n2"})
        self.assertEqual(self.queue(), {(MODE_BATCH, STATE_PENDING): 3})
        self.assertEqual(sorted(self.sent()), ["beta0", "beta1", "beta2"])

    def test_nor_with_a_finished_job_that_waits_for_it(self):
        self.ingest("c1", "alpha", kind=CHAT)
        self.sweep()
        self.chats(Unreadable("away"))
        stored_at = {}

        def saves(tick):
            for w in self.vectors.written:
                stored_at.setdefault(w[3], tick / 6)
            if tick % 30 == 10:
                self.ingest(f"note-{tick / 6:.2f}", f"beta{tick}", kind=MEMORY)
            if tick % 30 == 20:
                self.vendor.online = False
                self.ingest(f"sync-{tick / 6:.2f}", f"gamma{tick}", kind=MEMORY, mode=MODE_SYNC)
                self.vendor.online = True

        self.run_for(48, each=saves)
        self.assertIn("job-1", self.job_ids())
        self.assertEqual(self.rag.pending.get("A", CHAT, "c1").attempts, 0)
        self.assertGreater(len(stored_at), 15)
        for key, at in stored_at.items():
            self.assertLessEqual(at - float(key.split("-")[1]), 2.5, key)

    def test_nor_with_a_job_that_cannot_be_read_either(self):
        self.ingest("a-chat", "alpha", kind=CHAT)
        self.ingest("n1", "beta", kind=MEMORY)
        self.sweep()
        real = self.batch.results

        def unavailable(job, *, key):
            raise EmbeddingError("unavailable")

        self.batch.results = unavailable
        self.chats(Unreadable("away"))
        self.run_for(13)
        self.assertEqual([w[3] for w in self.vectors.written], ["n1"])
        self.assertEqual((self.times_paid("alpha"), self.queue()), (1, {(MODE_BATCH, STATE_PENDING): 1}))
        self.batch.results = real
        self.chats(True)
        self.run_for(3)
        self.assertEqual((self.queue(), len(self.vectors.written)), ({}, 2))

    def test_chats_alone_in_such_a_job_keep_it_until_there_is_an_answer(self):
        self.ingest("c1", "alpha", kind=CHAT)
        self.sweep()
        real, self.batch.results = self.batch.results, lambda job, *, key: (_ for _ in ()).throw(EmbeddingError("unavailable"))
        self.chats(Unreadable("away"))
        self.run_for(30)
        self.assertEqual((self.job_ids(), self.batch.discarded), (["job-1"], []))
        self.batch.results = real
        self.chats(True)
        self.run_for(1)
        self.assertEqual((self.queue(), self.times_paid("alpha"), len(self.vectors.written)), ({}, 1, 1))

    def test_a_job_with_both_keeps_the_results_that_wait_for_an_answer(self):
        self.ingest("c1", "alpha", kind=CHAT)
        self.ingest("n1", "beta", kind=MEMORY)
        self.sweep()
        self.batch.complete("job-1")
        self.chats(Unreadable("away"))
        polled = self.poll()
        self.assertEqual((polled.stored, polled.retry, self.job_ids(), self.batch.discarded), (1, 1, ["job-1"], []))
        self.chats(True)
        self.clock.advance(POLL)
        self.assertEqual((self.poll().stored, self.queue(), len(self.paid)), (1, {}, 1))


class DeleteVectorsCases:
    def test_the_vectors_and_rows_of_a_kind_go_and_the_text_stays(self):
        self.targets["B"] = EmbedTarget(SMALL.id, "key-b")
        for partition in ("A", "B"):
            for kind in (CHAT, MEMORY):
                self.ingest("stored", "alpha words", kind=kind, partition=partition, mode=MODE_SYNC)
        self.targets["A"] = EmbedTarget(LARGE.id, "key-a")
        self.ingest("other-model", "alpha beta", kind=CHAT, mode=MODE_SYNC)
        self.ingest("waiting", "gamma", kind=CHAT)
        self.unstorable["parked"] = ValueError("no")
        self.rag.config = dataclasses.replace(self.rag.config, max_attempts=1)
        self.ingest("parked", "delta", kind=CHAT, mode=MODE_SYNC)
        self.assertEqual(self.queue(), {(MODE_BATCH, STATE_PENDING): 1, (MODE_SYNC, STATE_FAILED): 1})

        self.assertEqual(self.rag.delete_vectors("A", CHAT), DeleteReport(vectors=2, pending=2))
        self.assertEqual((self.rag.vectors.count("A", SMALL, CHAT), self.rag.vectors.count("A", LARGE, CHAT)), (0, 0))
        self.assertEqual((self.rag.vectors.count("A", SMALL, MEMORY), self.rag.vectors.count("B", SMALL, CHAT)), (1, 1))
        self.assertEqual((self.queue(), self.rag.text.count("A", CHAT)), ({}, 4))
        self.assertEqual(self.keyword("alpha"), ["other-model", "stored"])
        self.assertEqual(self.rag.delete_vectors("A", CHAT), DeleteReport())
        with self.assertRaises(UnknownKind):
            self.rag.delete_vectors("A", "unheard")

    def test_the_results_of_a_job_in_flight_are_dropped(self):
        self.ingest("c1", "alpha", kind=CHAT)
        self.sweep()
        self.assertEqual(self.rag.delete_vectors("A", CHAT).pending, 1)
        self.batch.complete("job-1")
        self.assertEqual((self.poll().stored, self.vector_count(), self.batch.discarded), (0, 0, ["job-1"]))

    def test_a_poll_that_is_storing_writes_nothing_after_it(self):
        for n in range(5):
            self.ingest(f"c{n}", f"alpha{n}", kind=CHAT)
        self.sweep()
        self.batch.complete("job-1")

        def wipe():
            self.chats(False)
            self.rag.delete_vectors("A", CHAT)

        once(self.batch, "results", wipe)
        self.assertEqual((self.poll().stored, self.vector_count()), (0, 0))
        self.assertEqual(self.queue(), {})

    def test_a_write_that_crosses_it_is_taken_back_and_asked_about_again(self):
        for allowed in (False, True):
            with self.subTest(allowed_after=allowed):
                self.ingest("c1", "alpha", kind=CHAT)
                self.sweep()
                self.batch.complete("job-1")

                def wipe():
                    self.chats(allowed)
                    self.rag.delete_vectors("A", CHAT)

                once(self.vectors, "upsert", wipe)
                self.assertEqual(self.poll().stored, 0)
                self.assertEqual(self.vector_count(), 0)
                self.run_for(3)
                self.assertEqual((self.vector_count(), self.queue()), (1 if allowed else 0, {}))
                self.setUp()

    def test_a_synchronous_save_that_crosses_it(self):
        def wipe():
            self.chats(False)
            self.rag.delete_vectors("A", CHAT)

        once(self.vendor, "embed", wipe)
        self.assertFalse(self.ingest("c1", "alpha", kind=CHAT, mode=MODE_SYNC).embedded)
        self.assertEqual((self.vectors.written, self.queue(), self.keyword("alpha")), ([], {}, ["c1"]))


class QueueMissingCases:
    def queue_all(self, partition="A", kind=CHAT, *, limit=3, target=None, **options):
        """Every page's report."""
        reports, after = [], None
        while True:
            report = self.rag.queue_missing(partition, kind, target or self.targets[partition], after=after, limit=limit,
                                            now=self.clock(), **options)
            reports.append(report)
            if report.next is None:
                return reports
            after = report.next

    def test_turning_it_on_embeds_what_was_saved_while_it_was_off(self):
        self.ingest("before", "zero", kind=CHAT, mode=MODE_SYNC)
        self.chats(False)
        for n in range(8):
            self.ingest(f"c{n}", f"alpha{n}\n\nbeta{n}", kind=CHAT)
        self.ingest("n1", "note words", kind=MEMORY)
        self.run_for(1)
        self.chats(True)
        reports = self.queue_all()
        self.assertEqual([r.looked for r in reports], [3, 3, 3, 0])
        self.assertEqual((sum(r.queued for r in reports), sum(r.present for r in reports)), (8, 1))
        self.assertEqual(self.rag.pending.counts()[(MODE_BATCH, STATE_PENDING)], 8)
        self.run_for(3)
        self.assertEqual((self.rag.vectors.count("A", SMALL, CHAT), self.queue()), (17, {}))
        self.assertEqual(self.times_paid("zero"), 1)
        self.assertEqual(self.queue_all()[0].queued, 0)

    def test_a_key_added_later_embeds_what_was_saved_without_one(self):
        target = self.targets.pop("A")
        for n in range(4):
            self.assertFalse(self.ingest(f"c{n}", f"alpha{n}", kind=CHAT).queued)
        self.targets["A"] = target
        self.assertEqual(sum(r.queued for r in self.queue_all()), 4)
        self.run_for(3)
        self.assertEqual((self.vector_count(), self.queue()), (4, {}))

    def test_another_model_has_none_of_the_vectors(self):
        for n in range(4):
            self.ingest(f"c{n}", f"alpha{n}", kind=CHAT, mode=MODE_SYNC)
        self.targets["A"] = EmbedTarget(LARGE.id, "key-a")
        self.assertEqual(sum(r.queued for r in self.queue_all(mode=MODE_SYNC)), 4)
        self.assertEqual(self.queue(), {(MODE_SYNC, STATE_PENDING): 4})
        self.embed_pending()
        self.assertEqual((self.vector_count(spec=SMALL), self.vector_count(spec=LARGE)), (4, 4))

    def test_vectors_of_an_earlier_version_are_out_of_date(self):
        self.ingest("c1", "alpha", kind=CHAT, mode=MODE_SYNC)
        self.ingest("c2", "beta", kind=CHAT, mode=MODE_SYNC)
        self.chats(False)
        self.ingest("c1", "alpha changed", 2, kind=CHAT)
        self.chats(True)
        self.assertEqual([(r.queued, r.present) for r in self.queue_all()], [(1, 1)])
        self.run_for(3)
        self.assertEqual(self.vectors.written[-1][3:], ("c1", 2))

    def test_a_store_that_records_no_version_is_taken_at_its_word(self):
        self.ingest("c1", "alpha", kind=CHAT, mode=MODE_SYNC)
        self.rag.text.put(Doc("A", CHAT, "c1", "", 2), [Chunk(0, "changed")])
        versions = self.vectors.versions
        self.vectors.versions = lambda *args: dict.fromkeys(versions(*args))
        self.assertEqual([(r.queued, r.present) for r in self.queue_all()], [(0, 1)])

    def test_repeating_it_queues_nothing_twice_and_wakes_what_was_parked(self):
        self.rag.config = dataclasses.replace(self.rag.config, max_attempts=1)
        self.unstorable["c1"] = ValueError("no")
        self.ingest("c1", "alpha", kind=CHAT, mode=MODE_SYNC)
        self.ingest("c2", "beta", kind=CHAT)
        self.unstorable.clear()
        self.queue_all()
        self.queue_all()
        self.assertEqual(self.queue(), {(MODE_BATCH, STATE_PENDING): 2})
        self.sweep()
        self.queue_all()
        self.assertEqual(self.queue(), {(MODE_BATCH, STATE_SUBMITTED): 2})
        self.assertEqual(len(self.batch.submitted), 1)

    def test_what_is_not_allowed_or_not_known_is_not_queued(self):
        self.chats(False)
        self.ingest("c1", "alpha", kind=CHAT)
        self.asked.clear()
        self.assertEqual(self.queue_all(), [MissingReport(not_allowed=True)])
        self.assertEqual(self.asked, [("A", CHAT)])
        self.chats(Unreadable("away"))
        with self.assertRaises(PermissionUnknown):
            self.queue_all()
        self.assertEqual((self.queue(), self.sent()), ({}, []))

    def test_withdrawn_again_after_it_queued(self):
        self.chats(False)
        self.ingest("c1", "alpha", kind=CHAT)
        self.chats(True)
        self.queue_all()
        self.chats(False)
        self.run_for(2)
        self.assertEqual((self.queue(), self.sent(), self.refused()), ({}, [], 2))

    def test_it_sends_nothing_itself_and_stays_with_its_customer(self):
        self.targets["B"] = EmbedTarget(SMALL.id, "key-b")
        target = self.targets.pop("A")
        self.ingest("c1", "alpha", kind=CHAT)
        self.targets["A"] = target
        self.rag.text.put(Doc("B", CHAT, "theirs", "", 1), [Chunk(0, "theirs")])
        self.assertEqual([r.looked for r in self.queue_all()], [1])
        self.assertEqual([(row.partition, row.key) for row in self.every_row()], [("A", "c1")])
        self.assertEqual(self.sent(), [])

    def test_what_it_cannot_do_is_refused(self):
        target = self.targets["A"]
        for call, error in ((lambda: self.rag.queue_missing("A", "unheard", target), UnknownKind),
                            (lambda: self.rag.queue_missing("A", CHAT, EmbedTarget("hash/unheard")), UnknownModel),
                            (lambda: self.rag.queue_missing("A", CHAT, target, limit=0), ValueError),
                            (lambda: self.rag.queue_missing("A", CHAT, target, mode="later"), ValueError),
                            (lambda: self.make_rag(pending=None).queue_missing("A", CHAT, target), ValueError)):
            with self.subTest(error=error.__name__), self.assertRaises(error):
                call()


class MemoryConsentTest(ConsentCases, DeleteVectorsCases, QueueMissingCases, ConsentCase):
    pass


class ContextualConsentTest(ConsentCases, DeleteVectorsCases, QueueMissingCases, ConsentCase):
    contextual = True


class SqliteConsentTest(ConsentCases, DeleteVectorsCases, QueueMissingCases, ConsentCase):
    def make_stores(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        db = Database(os.path.join(folder.name, "rag.db"))
        self.addCleanup(db.close)
        return SqlitePending(db, clock=self.clock), SqliteJobs(db)


class DynamoConsentTest(ConsentCases, DeleteVectorsCases, QueueMissingCases, DynamoCase, ConsentCase):
    def make_stores(self):
        name = self.table()
        return DynamoPending(name, client=self.client, clock=self.clock), DynamoJobs(name, client=self.client)


class HostsAnswerTest(PipelineCase):
    def test_a_rag_is_not_built_without_the_hosts_answer(self):
        for given in ({}, {"may_embed": None}, {"may_embed": True}):
            with self.subTest(given), self.assertRaisesRegex(TypeError, "may_embed"):
                Rag(RagConfig(), text=self.rag.text, **given)

    def test_a_host_that_embeds_everything_says_so(self):
        rag = self.make_rag(may_embed=embed_everything)
        self.assertIs(rag.may_embed, embed_everything)
        self.assertIs(embed_everything("anyone", "anything"), True)
        self.rag = rag
        self.assertTrue(self.ingest("n1", "alpha", mode=MODE_SYNC).embedded)
        self.assertEqual(self.sink.total(metrics.EMBED_NOT_ALLOWED), 0)


if __name__ == "__main__":
    unittest.main()
