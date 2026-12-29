"""Batch jobs that cannot be sent, asked about or read, whatever the reason:
no item waits for ever, no customer waits for another item's job, and what
was paid for is not bought again while it can still be had."""
import dataclasses
import os
import tempfile
import unittest

from dynamo_queue_table import DynamoCase
from pipeline_case import HOUR, KIND, ScheduleCase

from encoding_library.adapters.dynamo_pending import DynamoJobs, DynamoPending
from encoding_library.adapters.sqlite_db import Database
from encoding_library.adapters.sqlite_pending import SqliteJobs, SqlitePending
from encoding_library.core import metrics
from encoding_library.core.config import MODE_BATCH, MODE_SYNC
from encoding_library.core.embed.protocol import EmbedderUnavailable, EmbeddingError
from encoding_library.core.pipeline.ingest import DeleteReport
from encoding_library.core.pipeline.stores import STATE_FAILED, STATE_PENDING

DAY = 24
FOR_GOOD = ("redirected", "unsafe_request", "unsupported_model", "response_too_large")
CODES = (*FOR_GOOD, "unavailable", "rate_limited", "key_missing", "key_rejected", "quota_exhausted", "not_found",
         "bad_request", "bad_response", "input_too_large", "batch_too_large", "a code of tomorrow", "OSError", "ValueError")


def failure(code) -> Exception:
    if code in ("OSError", "ValueError"):
        return {"OSError": OSError, "ValueError": ValueError}[code]("no")
    return EmbedderUnavailable("no") if code == "unavailable" else EmbeddingError(code, retriable=code == "rate_limited")


class UnreadableCase(ScheduleCase):
    def setUp(self):
        super().setUp()
        self.failed_calls = {"submit": 0, "status": 0, "results": 0}
        self.stored_at: dict[str, float] = {}
        upsert = self.vectors.upsert

        def noting(partition, kind, spec, rows):
            out = upsert(partition, kind, spec, rows)
            for row in rows:
                self.stored_at[row.key] = self.hours()
            return out

        self.vectors.upsert = noting

    def fails(self, call, code):
        """The batch endpoint's `call` fails from now on."""
        real = getattr(self.batch, call)

        def failing(*args, **kwargs):
            self.failed_calls[call] += 1
            raise failure(code)

        setattr(self.batch, call, failing)
        return lambda: setattr(self.batch, call, real)

    def batches_paid(self):
        return sum(mode == MODE_BATCH for _, mode, _ in self.paid)

    def saves(self, *, batch=(), sync=()):
        """Items saved at these hours; the synchronous ones while the vendor is away, so that the worker makes them."""
        def each(tick):
            for hour in batch:
                if tick == int(hour * 6):
                    self.ingest(f"batch-{hour}", f"batch{hour} words")
            for hour in sync:
                if tick == int(hour * 6):
                    self.vendor.online = False
                    self.ingest(f"sync-{hour}", f"sync{hour} words", mode=MODE_SYNC)
                    self.vendor.online = True
        return each


class NothingWaitsForEver(UnreadableCase):
    """Every way a batch call can fail, for seven days."""

    def test_every_item_ends_stored(self):
        for call in ("results", "status", "submit"):
            for code in CODES:
                with self.subTest(call=call, code=code):
                    self.fails(call, code)
                    self.run_for(7 * DAY, each=self.saves(batch=(0, 2, 40), sync=(1, 30)))
                    self.assertEqual((self.queue(), self.job_ids()), ({}, []))
                    late = {key: at - float(key.split("-")[1]) for key, at in self.stored_at.items()}
                    self.assertEqual(len(late), 5)
                    for key, hours in late.items():
                        self.assertLessEqual(hours, 1.0 if key.startswith("sync") else 15.0, key)
                    for key in ("batch0", "batch2", "batch40"):
                        self.assertLessEqual(self.times_paid(f"{key} words"), 2)
                    self.setUp()

    def test_every_item_a_store_never_takes_ends_parked(self):
        for call in ("results", "status", "submit"):
            for code in ("redirected", "unavailable", "key_rejected", "not_found", "bad_response"):
                with self.subTest(call=call, code=code):
                    self.fails(call, code)
                    self.unstorable["batch-0"] = ValueError("a key over the limit")
                    self.run_for(7 * DAY, each=self.saves(batch=(0, 2)))
                    self.assertEqual(self.queue(), {(MODE_SYNC, STATE_FAILED): 1})
                    self.assertEqual((self.job_ids(), list(self.stored_at)), ([], ["batch-2"]))
                    self.assertLessEqual(self.times_paid("batch0 words"), 9)
                    self.setUp()

    def test_with_the_key_refused_everywhere_they_wait_for_the_key_alone(self):
        for call in ("results", "status", "submit"):
            for code in ("key_rejected", "quota_exhausted"):
                with self.subTest(call=call, code=code):
                    mend = self.fails(call, code)
                    embed = self.vendor.embed

                    def refused(*args, **kwargs):
                        raise EmbeddingError(code)

                    self.vendor.embed = refused
                    self.run_for(3 * DAY, each=self.saves(batch=(0, 2), sync=(1,)))
                    self.assertEqual((self.stored_at, sum(self.queue().values())), ({}, 3))
                    self.assertEqual(set(self.attempts().values()), {0})
                    mend()
                    self.vendor.embed = embed
                    self.run_for(4)
                    self.assertEqual((len(self.stored_at), self.queue(), self.job_ids()), (3, {}, []))
                    for text in ("batch0 words", "batch2 words", "sync1 words"):
                        self.assertEqual(self.times_paid(text), 1, text)
                    self.setUp()


class UnreadableCases:
    # --- an answer no later read could get -----------------------------------
    def test_a_redirected_download_gives_the_job_up_at_once_and_ends_batches_for_the_model(self):
        self.ingest("n1", "alpha one\n\nalpha two")
        self.ingest("n2", "beta")
        self.sweep()
        self.batch.complete("job-1")
        self.fails("results", "redirected")
        polled = self.poll()
        self.assertEqual((polled.failed, polled.completed, polled.released, polled.overdue.items), (1, 0, 2, 2))
        self.assertEqual((self.queue(), self.job_ids(), self.batch.discarded), ({}, [], ["job-1"]))
        self.assertEqual(self.failed_calls["results"], 1)
        self.assertEqual(self.sink.total(metrics.BATCH_JOBS, state="unreadable"), 1)
        self.assertEqual(self.sink.total(metrics.ITEMS_RELEASED, code="redirected"), 2)
        self.assertEqual(self.sink.total(metrics.ADAPTER_ERRORS, operation="batch_off", code="redirected"), 1)

        self.ingest("n3", "gamma")
        swept = self.sweep()
        self.assertEqual((swept.stored, self.batches_paid()), (1, 1))
        self.run_for(3 * DAY, each=self.saves(batch=(1, 30, 60)))
        self.assertEqual((self.batches_paid(), len(self.stored_at), self.queue()), (1, 6, {}))

    def test_another_process_sends_none_for_a_day_and_then_one_to_find_out(self):
        self.ingest("n1", "alpha")
        self.sweep()
        self.batch.complete("job-1")
        mend = self.fails("results", "redirected")
        self.poll()
        self.batch.limits = dataclasses.replace(self.batch.limits, max_inputs=1)

        def as_another_process():
            self.rag.batches_off.clear()

        for n in range(3):
            self.ingest(f"later{n}", f"beta{n}")
        as_another_process()
        self.assertEqual((self.sweep().stored, self.batches_paid()), (3, 1))
        self.clock.advance(25 * HOUR)
        for n in range(3):
            self.ingest(f"next-day{n}", f"gamma{n}")
        as_another_process()
        self.assertEqual((self.sweep().stored, self.batches_paid()), (2, 2))
        mend()
        self.batch.complete("job-2")
        self.assertEqual(self.poll().stored, 1)
        for n in range(3):
            self.ingest(f"mended{n}", f"delta{n}")
        self.assertEqual((self.sweep().submitted, self.batches_paid()), (3, 5))

    def test_an_endpoint_that_can_never_be_sent_to_is_left_in_the_same_sweep(self):
        self.fails("submit", "unsupported_model")
        for n in range(3):
            self.ingest(f"n{n}", f"alpha{n}")
        swept = self.sweep()
        self.assertEqual((swept.stored, swept.failed, self.queue()), (3, 0, {}))
        self.assertEqual((self.failed_calls["submit"], self.batches_paid()), (1, 0))

    def test_a_job_the_vendor_no_longer_knows_is_paid_for_once(self):
        self.fails("status", "not_found")
        self.ingest("n1", "alpha")
        self.sweep()
        polled = self.poll()
        self.assertEqual((polled.failed, polled.overdue.items, self.queue(), self.job_ids()), (1, 1, {}, []))
        self.assertEqual([mode for _, mode, _ in self.paid], [MODE_BATCH, MODE_SYNC])
        self.assertEqual(self.rag.batches_off, set())
        self.assertEqual(self.sink.total(metrics.ITEMS_RELEASED, code="not_found"), 1)

    def test_what_the_budget_leaves_over_is_never_batched_again(self):
        for call, code in (("results", "redirected"), ("results", "not_found"), ("status", "not_found")):
            with self.subTest(call=call, code=code):
                self.rag.config = dataclasses.replace(self.rag.config, embed_pass_chunks=2)
                for n in range(5):
                    self.ingest(f"n{n}", f"alpha{n}")
                self.sweep()
                self.batch.complete("job-1")
                self.fails(call, code)
                self.assertEqual(self.poll().overdue.items, 2)
                self.assertEqual(self.queue(), {(MODE_SYNC, STATE_PENDING): 3})
                self.assertEqual({row.attempts for row in self.every_row()}, {0})
                self.run_for(1)
                self.assertEqual((self.queue(), self.batches_paid()), ({}, 1))
                self.setUp()

    # --- an answer that may still come ---------------------------------------
    def test_a_download_that_fails_for_a_while_is_read_later_and_paid_once(self):
        self.ingest("n1", "alpha")
        mend = self.fails("results", "unavailable")
        self.run_for(8, each=self.saves(sync=(2, 5)))
        self.assertEqual(sorted(self.stored_at), ["sync-2", "sync-5"])
        self.assertLessEqual(self.stored_at["sync-2"], 2.5)
        self.assertIsNone(self.rag.pending.held("A"))
        mend()
        self.run_for(1)
        self.assertEqual((sorted(self.stored_at), self.times_paid("alpha"), self.queue()), (["n1", "sync-2", "sync-5"], 1, {}))
        self.assertEqual(self.rag.batches_off, set())

    def test_at_the_cutoff_one_item_finds_out_and_the_rest_follow(self):
        for n in range(4):
            self.ingest(f"n{n}", f"alpha{n}")
        self.fails("results", "key_rejected")
        self.run_for(11.9)
        self.assertEqual((len(self.paid), self.job_ids()), (1, ["job-1"]))
        self.run_for(0.6)
        self.assertEqual([texts for _, mode, texts in self.paid if mode == MODE_SYNC],
                         [("alpha0",), ("alpha1", "alpha2", "alpha3")])
        self.assertEqual((self.queue(), self.job_ids(), self.batch.discarded), ({}, [], ["job-1"]))

    def test_paid_results_are_kept_while_the_key_is_refused_for_everything(self):
        self.ingest("n1", "alpha")
        mend = self.fails("results", "key_rejected")
        embed, tries = self.vendor.embed, []

        def refused(*args, **kwargs):
            tries.append(self.hours())
            raise EmbeddingError("key_rejected")

        self.vendor.embed = refused
        self.run_for(3 * DAY)
        self.assertEqual((self.job_ids(), self.batch.cancelled, self.batch.discarded), (["job-1"], [], []))
        self.assertGreaterEqual(tries[0], 12.0)
        self.assertLessEqual(len(tries), 65)
        mend()
        self.vendor.embed = embed
        self.run_for(2)
        self.assertEqual((self.semantic("alpha"), len(self.paid), self.queue()), (["n1"], 1, {}))

    def test_a_job_without_rows_that_cannot_be_read_is_given_up(self):
        self.ingest("n1", "alpha")
        self.sweep()
        self.fails("results", "bad_response")
        self.batch.complete("job-1")
        self.rag.pending.cancel("A", KIND, "n1")
        self.run_for(13)
        self.assertEqual((self.job_ids(), len(self.paid)), ([], 1))

    # --- one item's job is not the customer's trouble ------------------------
    def test_results_a_store_will_not_take_do_not_stop_the_customers_other_items(self):
        self.ingest("bad", "alpha")
        self.sweep()
        self.unstorable["bad"] = OSError("refused, for a reason it does not say")
        self.run_for(2 * DAY, each=self.saves(batch=(2, 20), sync=(3, 21, 40)))
        self.assertEqual(sorted(self.stored_at), ["batch-2", "batch-20", "sync-21", "sync-3", "sync-40"])
        for key, at in self.stored_at.items():
            self.assertLessEqual(at - float(key.split("-")[1]), 4.0, key)
        self.run_for(5 * DAY, each=self.saves(sync=tuple(range(100, 220, 6))))
        self.assertEqual({state for _, state in self.queue()}, {STATE_FAILED})
        self.assertEqual(self.job_ids(), [])
        self.assertLessEqual(self.times_paid("alpha"), 10)

    def test_nor_one_who_has_synchronous_items_only(self):
        self.ingest("bad", "alpha")
        self.sweep()
        self.unstorable["bad"] = OSError("refused, for a reason it does not say")
        self.run_for(1 * DAY, each=self.saves(sync=(9,)))
        self.assertLessEqual(self.stored_at["sync-9"], 9.5)

    def test_normal_calls_that_are_refused_for_now_do_not_stop_the_batch_items(self):
        embed = self.vendor.embed

        def limited(*args, **kwargs):
            raise EmbeddingError("rate_limited", retriable=True)

        self.vendor.embed = limited
        self.run_for(2 * DAY, each=self.saves(batch=(2, 9, 20, 31), sync=(1, 8, 19)))
        self.assertEqual(sorted(self.stored_at), ["batch-2", "batch-20", "batch-31", "batch-9"])
        for key, at in self.stored_at.items():
            self.assertLessEqual(at - float(key.split("-")[1]), 2.0, key)
        self.vendor.embed = embed
        self.run_for(2)
        self.assertEqual((len(self.stored_at), self.queue(), self.batches_paid()), (7, {}, 4))

    def test_a_synchronous_item_the_store_refuses_does_not_stop_the_batch_items(self):
        self.unstorable["sync-0"] = OSError("refused, for a reason it does not say")
        self.run_for(3 * DAY, each=self.saves(sync=(0,), batch=(1, 6, 17, 28, 39, 50)))
        self.assertEqual(len(self.stored_at), 6)
        for key, at in self.stored_at.items():
            self.assertLessEqual(at - float(key.split("-")[1]), 2.0, key)

    # --- which endpoint ------------------------------------------------------
    def test_a_model_that_is_not_batch_capable_goes_through_normal_calls(self):
        self.ingest("flying", "alpha")
        self.sweep()
        self.rag.registry.add(dataclasses.replace(self.specs[0], batch_capable=False))
        self.ingest("n2", "beta")
        self.assertEqual((self.sweep().stored, self.batches_paid()), (1, 1))
        self.batch.complete("job-1")
        self.assertEqual((self.poll().stored, self.queue()), (1, {}))

    # --- what the vendor keeps -----------------------------------------------
    def test_a_deletion_the_vendor_refuses_is_reported(self):
        for answer in (False, True):
            with self.subTest(deleted=answer):
                self.ingest("n1", "alpha")
                self.sweep()
                self.batch.discard = lambda job, *, key: answer
                report = self.rag.delete_partition("A", target=self.targets["A"], now=self.clock())
                self.assertEqual(report, DeleteReport(text=1, pending=1, jobs=1, undiscarded=0 if answer else 1))
                self.assertEqual(self.ended_ids(), [] if answer else ["job-1"])
                self.setUp()


class MemoryUnreadableTest(UnreadableCases, UnreadableCase):
    pass


class ContextualUnreadableTest(UnreadableCases, UnreadableCase):
    contextual = True


class SqliteUnreadableTest(UnreadableCases, UnreadableCase):
    def make_stores(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        db = Database(os.path.join(folder.name, "rag.db"))
        self.addCleanup(db.close)
        return SqlitePending(db, clock=self.clock), SqliteJobs(db)


class DynamoUnreadableTest(UnreadableCases, DynamoCase, UnreadableCase):
    def make_stores(self):
        name = self.table()
        return DynamoPending(name, client=self.client, clock=self.clock), DynamoJobs(name, client=self.client)


if __name__ == "__main__":
    unittest.main()
