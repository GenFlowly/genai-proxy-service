"""Items stored several to a write, each with the guarantees it had alone, and
a call that is given a deadline."""
import dataclasses
import os
import tempfile
import unittest
from unittest import mock

from dynamo_queue_table import DynamoCase
from pipeline_case import KIND, POLL, Killed, ScheduleCase, kill, once

from encoding_library.adapters.dynamo_pending import DynamoJobs, DynamoPending
from encoding_library.adapters.sqlite_db import Database
from encoding_library.adapters.sqlite_pending import SqliteJobs, SqlitePending
from encoding_library.core import metrics
from encoding_library.core.config import MODE_BATCH, MODE_SYNC, RagConfig
from encoding_library.core.embed.protocol import EmbeddingError
from encoding_library.core.pipeline import batch as pipeline_batch
from encoding_library.core.pipeline.batch import EmbedReport
from encoding_library.core.pipeline.stores import STATE_PENDING, STATE_SUBMITTED, Hold


class GroupCase(ScheduleCase):
    with_records = True

    def setUp(self):
        super().setUp()
        self.writes: list[list[str]] = []
        upsert = self.vectors.upsert

        def noting(partition, kind, spec, rows):
            self.writes.append([row.key for row in rows])
            return upsert(partition, kind, spec, rows)

        self.vectors.upsert = noting
        self.config(store_rows=4)

    def config(self, **values):
        self.rag.config = dataclasses.replace(self.rag.config, **values)

    def flying(self, count=4, *, chunks=1, kind=KIND):
        """`count` items whose batch has finished."""
        for n in range(count):
            self.ingest(f"n{n}", "\n\n".join(f"word{n} part{c}" for c in range(chunks)), kind=kind)
            self.clock.advance(1)
        self.sweep()
        for job_id in self.job_ids():
            self.batch.complete(job_id)

    def stored(self):
        return sorted({key for _, _, key, _ in self.vectors.stored})


class GroupedWriteCases:
    def test_items_share_a_write_up_to_the_configured_rows_and_none_is_cut(self):
        for n, size in enumerate((1, 2, 1, 3, 6, 1, 1)):
            self.ingest(f"n{n}", "\n\n".join(f"part{c}" for c in range(size)))
            self.clock.advance(1)
        self.sweep()
        self.batch.complete("job-1")
        self.assertEqual(self.poll().stored, 7)
        self.assertEqual(self.writes, [["n0", "n1", "n1", "n2"], ["n3"] * 3, ["n4"] * 6, ["n5", "n6"]])
        self.assertEqual(self.queue(), {})

    def test_a_write_holds_one_kind(self):
        for n in range(3):
            self.ingest(f"a{n}", f"alpha{n}", mode=MODE_BATCH)
            self.ingest(f"m{n}", f"beta{n}", kind="message", mode=MODE_BATCH)
            self.clock.advance(1)
        self.sweep()
        self.batch.complete("job-1")
        self.assertEqual(self.poll().stored, 6)
        self.assertEqual(sorted(self.writes), [["a0", "a1", "a2"], ["m0", "m1", "m2"]])

    def test_the_synchronous_pass_shares_writes_too(self):
        self.vendor.online = False
        for n in range(6):
            self.ingest(f"n{n}", f"word{n}", mode=MODE_SYNC)
            self.clock.advance(1)
        self.vendor.online = True
        self.assertEqual(self.embed_pending(), EmbedReport(items=6, chunks=6))
        self.assertEqual([len(write) for write in self.writes], [4, 2])

    def test_a_write_of_the_synchronous_pass_holds_one_kind_too(self):
        self.vendor.online = False
        for n in range(2):
            self.ingest(f"a{n}", f"alpha{n}", mode=MODE_SYNC)
            self.ingest(f"m{n}", f"beta{n}", kind="message", mode=MODE_SYNC)
            self.clock.advance(1)
        self.vendor.online = True
        self.assertEqual(self.embed_pending().items, 4)
        self.assertEqual(sorted(self.writes), [["a0", "a1"], ["m0", "m1"]])
        self.assertEqual([self.rag.vectors.count("A", self.specs[0], kind) for kind in (KIND, "message")], [2, 2])

    # --- one bad item --------------------------------------------------------
    def test_one_bad_item_costs_only_itself_its_attempt(self):
        for error in (ValueError("a key over the limit"), OSError("refused, it does not say why")):
            with self.subTest(error=type(error).__name__):
                self.unstorable["n1"] = error
                self.flying()
                polled = self.poll()
                self.assertEqual((polled.stored, polled.released, polled.errors), (3, 1, 1))
                self.assertEqual(self.stored(), ["n0", "n2", "n3"])
                self.assertEqual(self.writes, [["n0", "n1", "n2", "n3"], ["n0"], ["n1"], ["n2"], ["n3"]])
                self.assertEqual([(r.key, r.attempts) for r in self.every_row()], [("n1", 1)])
                self.assertEqual((len(self.paid), self.job_ids()), (1, []))
                self.setUp()

    def test_one_bad_item_of_the_synchronous_pass(self):
        self.unstorable["n1"] = ValueError("no")
        self.vendor.online = False
        for n in range(4):
            self.ingest(f"n{n}", f"word{n}", mode=MODE_SYNC)
        self.vendor.online = True
        self.assertEqual(self.embed_pending(), EmbedReport(items=3, chunks=3, failed=1))
        self.assertEqual((len(self.paid), [(r.key, r.attempts) for r in self.every_row()]), (1, [("n1", 1)]))

    def test_a_vector_of_another_length_keeps_its_item_out_of_the_group(self):
        real = self.vendor.embed

        def one_short(texts, **kwargs):
            answer = real(texts, **kwargs)
            return dataclasses.replace(answer, vectors=[v[:-1] if "word2" in t else v for t, v in zip(texts, answer.vectors)])

        self.vendor.online = False
        for n in range(4):
            self.ingest(f"n{n}", f"word{n}", mode=MODE_SYNC)
        self.vendor.online = True
        self.vendor.embed = one_short
        self.assertEqual(self.embed_pending(), EmbedReport(items=3, chunks=3, failed=1))
        self.assertEqual(self.writes, [["n0", "n1", "n3"]])

    def test_a_store_that_is_away_costs_nobody_an_attempt_and_the_results_stay(self):
        self.store_error = OSError("no route")
        self.flying(12)
        self.config(give_up_failures=3)
        polled = self.poll()
        self.assertEqual((polled.stored, polled.retry, polled.released), (0, 1, 0))
        self.assertEqual(len(self.writes), 3)
        self.assertEqual({row.attempts for row in self.every_row()}, {0})
        self.assertEqual(self.queue(), {(MODE_BATCH, STATE_SUBMITTED): 12})
        self.store_error = None
        self.assertEqual((self.poll().stored, len(self.paid)), (12, 1))

    def test_when_the_pass_gives_up_within_a_group_what_was_paid_for_is_kept(self):
        self.config(give_up_failures=3, store_rows=100)
        self.flying(9)
        self.store_error = OSError("no route")
        for _ in range(8):
            self.assertEqual((self.poll().stored, self.batches(), self.job_ids()), (0, 1, ["job-1"]))
            self.clock.advance(1)
        self.store_error = None
        self.assertEqual((self.poll().stored, self.queue(), self.batches()), (9, {}, 1))

    def batches(self):
        return sum(mode == MODE_BATCH for _, mode, _ in self.paid)

    def test_checks_that_all_fail_end_the_partitions_pass(self):
        self.config(give_up_failures=3, store_rows=100)
        self.flying(12)
        asked, exists = [], self.records.exists

        def failing(partition, kind, key, **kwargs):
            asked.append(key)
            raise TimeoutError("no answer")

        self.records.exists = failing
        polled = self.poll()
        self.assertEqual((polled.stored, polled.retry, len(asked), self.writes), (0, 1, 3, []))
        self.assertEqual({row.attempts for row in self.every_row()}, {0})
        self.records.exists = exists
        self.assertEqual((self.poll().stored, len(self.paid)), (12, 1))

    def test_checks_that_all_fail_leave_the_partitions_other_jobs_alone(self):
        self.config(give_up_failures=3, store_rows=100)
        self.batch.limits = dataclasses.replace(self.batch.limits, max_inputs=6)
        self.flying(12)
        read, results = [], self.batch.results
        self.batch.results = lambda job, *, key: read.append(job.job_id) or results(job, key=key)
        exists = self.records.exists
        self.records.exists = mock.Mock(side_effect=TimeoutError("no answer"))
        polled = self.poll()
        self.assertEqual((polled.jobs, polled.retry, polled.waiting, read), (2, 1, 1, ["job-1"]))
        self.records.exists = exists
        self.assertEqual((self.poll().stored, len(self.paid)), (12, 2))

    def test_checks_that_fail_here_and_there_do_not(self):
        self.config(give_up_failures=3, store_rows=100)
        self.flying(12)
        exists = self.records.exists

        def failing(partition, kind, key, **kwargs):
            if key in ("n1", "n3", "n5", "n7", "n9"):
                raise TimeoutError("no answer")
            return exists(partition, kind, key, **kwargs)

        self.records.exists = failing
        self.assertEqual((self.poll().stored, len(self.writes)), (7, 1))

    def test_rows_that_cannot_be_closed_end_the_partitions_pass_and_nothing_is_lost(self):
        self.config(give_up_failures=3, store_rows=100)
        self.flying(12)
        real, asked = self.rag.pending.settle, []

        def failing(*args):
            asked.append(args)
            raise TimeoutError("no answer")

        self.rag.pending.settle = failing
        polled = self.poll()
        self.assertEqual((polled.stored, polled.retry, len(asked)), (0, 1, 3))
        self.assertEqual(self.queue(), {(MODE_BATCH, STATE_SUBMITTED): 12})
        self.rag.pending.settle = real
        self.assertEqual((self.poll().stored, len(self.paid), self.queue()), (12, 1, {}))

    def test_items_written_but_not_confirmed_are_not_paid_for_again(self):
        self.config(give_up_failures=3, store_rows=100)
        self.flying(12)
        real = self.rag.pending.settle

        def failing(row):
            if row.key in ("n0", "n1", "n2"):
                raise ValueError("no")
            return real(row)

        self.rag.pending.settle = failing
        self.assertEqual((self.poll().retry, self.job_ids()), (1, ["job-1"]))
        self.rag.pending.settle = real
        self.run_for(3)
        self.assertEqual((self.queue(), self.vector_count()), ({}, 12))
        self.assertEqual({self.times_paid(f"word{n} part0") for n in range(3, 12)}, {1})

    # --- what changes while a group is written -------------------------------
    def test_all_of_a_group_is_confirmed_before_a_failure_ends_the_pass(self):
        self.vendor.online = False
        for n in range(4):
            self.ingest(f"n{n}", f"word{n}", mode=MODE_SYNC)
            self.clock.advance(1)
        self.vendor.online = True
        real = self.rag.pending.settle

        def settle(row):
            if row.key == "n0":
                raise EmbeddingError("unavailable")
            return real(row)

        def delete_one():
            self.rag.delete("A", KIND, "n3")
            self.rag.pending.settle = settle

        once(self.vectors, "upsert", delete_one)
        self.assertEqual(self.embed_pending().items, 2)
        self.assertEqual(self.writes, [["n0", "n1", "n2", "n3"]])
        held = self.rag.vectors.versions("A", self.specs[0], KIND, ["n0", "n1", "n2", "n3"])
        self.assertEqual(held, {"n0": 1, "n1": 1, "n2": 1})
        self.assertEqual([row.key for row in self.every_row()], ["n0"])

    def meddle(self):
        """One item is saved again, one deleted, one cancelled with its kind's vectors, one's record goes."""
        self.ingest("n0", "newer words", 2)
        self.rag.delete("A", KIND, "n1")
        self.rag.pending.cancel("A", KIND, "n2")

    def test_items_that_change_before_or_during_a_groups_write_are_settled_each_for_itself(self):
        for before in (True, False):
            with self.subTest(before_the_write=before):
                self.flying()
                once(self.vectors, "upsert", self.meddle, before=before)
                polled = self.poll()
                self.assertEqual((polled.stored, polled.dropped, self.writes), (1, 3, [["n0", "n1", "n2", "n3"]]))
                self.assertEqual(self.rag.vectors.versions("A", self.specs[0], KIND, ["n1", "n2", "n3"]), {"n3": 1})
                self.assertEqual([(r.key, r.version, r.state) for r in self.every_row()],
                                 [("n0", 2, STATE_PENDING), ("n2", 1, STATE_PENDING)])
                self.run_for(3)
                self.assertEqual(self.rag.vectors.versions("A", self.specs[0], KIND, ["n0", "n1", "n2", "n3"]),
                                 {"n0": 2, "n2": 1, "n3": 1})
                self.assertEqual(self.queue(), {})
                self.setUp()

    def test_an_item_whose_record_is_gone_is_left_out_and_forgotten(self):
        self.flying()
        self.records.remove("A", KIND, "n2")
        polled = self.poll()
        self.assertEqual((polled.stored, polled.dropped, self.writes), (3, 1, [["n0", "n1", "n3"]]))
        self.assertEqual((self.rag.text.chunks("A", KIND, "n2"), self.queue()), ([], {}))

    def test_a_record_check_that_fails_for_one_item_keeps_that_one(self):
        self.flying()
        exists = self.records.exists

        def failing(partition, kind, key, **kwargs):
            if key == "n1":
                raise TimeoutError("no answer")
            return exists(partition, kind, key, **kwargs)

        self.records.exists = failing
        self.assertEqual(self.poll().stored, 3)
        self.assertEqual(self.keyword("word1"), ["n1"])
        self.assertEqual([r.key for r in self.every_row()], ["n1"])

    # --- a process that dies -------------------------------------------------
    def test_killed_after_the_write_before_any_row_is_closed(self):
        self.flying()
        once(self.rag.pending, "settle", kill)
        with self.assertRaises(Killed):
            self.poll()
        self.assertEqual((self.stored(), self.queue()), (["n0", "n1", "n2", "n3"], {(MODE_BATCH, STATE_SUBMITTED): 4}))
        self.clock.advance(POLL)
        self.assertEqual((self.poll().stored, self.queue(), self.job_ids(), len(self.paid)), (4, {}, [], 1))
        self.assertEqual(self.vector_count(), 4)

    def test_killed_with_half_of_the_rows_closed(self):
        self.flying()
        real, closed = self.rag.pending.settle, []

        def settle(*args):
            if len(closed) == 2:
                self.rag.pending.settle = real
                raise Killed()
            closed.append(args)
            return real(*args)

        self.rag.pending.settle = settle
        with self.assertRaises(Killed):
            self.poll()
        self.assertEqual(self.queue(), {(MODE_BATCH, STATE_SUBMITTED): 2})
        self.clock.advance(POLL)
        self.assertEqual((self.poll().stored, self.writes[-1], self.vector_count(), len(self.paid)), (2, ["n2", "n3"], 4, 1))

    def test_a_download_that_breaks_off_stores_what_came_whole(self):
        self.config(store_rows=100)
        self.flying()
        real = self.batch.results

        def breaking(job, *, key):
            for n, result in enumerate(real(job, key=key)):
                if n == 3:
                    raise EmbeddingError("unavailable")
                yield result

        self.batch.results = breaking
        polled = self.poll()
        self.assertEqual((polled.stored, polled.retry, self.stored()), (3, 1, ["n0", "n1", "n2"]))
        self.batch.results = real
        self.assertEqual((self.poll().stored, len(self.paid), self.queue()), (1, 1, {}))


class DeadlineCases:
    """Every step of the store or the vendor takes a while on a clock of its own."""

    def setUp(self):
        super().setUp()
        self.elapsed = 0.0
        patch = mock.patch.object(pipeline_batch, "_timer", lambda: self.elapsed)
        patch.start()
        self.addCleanup(patch.stop)

    def takes(self, target, name, seconds):
        real = getattr(target, name)

        def call(*args, **kwargs):
            self.elapsed += seconds
            return real(*args, **kwargs)

        setattr(target, name, call)

    def before(self, seconds):
        """The arguments of a call that must begin nothing after `seconds`."""
        return {"targets": self.target_of, "now": self.clock(), "deadline": self.clock() + seconds}

    def assert_no_harm(self):
        self.assertIsNone(self.rag.pending.held("A"))
        self.assertEqual({row.attempts for row in self.every_row()} - {0}, set())
        self.assertEqual(self.sink.total(metrics.ADAPTER_ERRORS, adapter="pipeline"), 0)

    def test_a_poll_stops_between_writes_with_everything_stored_so_far_closed(self):
        self.config(store_rows=2)
        self.flying(10)
        self.takes(self.vectors, "upsert", 30.0)
        polled = self.rag.poll(**self.before(70.0))
        # Three writes before it, and what was read by then.
        self.assertEqual((polled.stopped, polled.stored, polled.retry), (True, 7, 1))
        self.assertEqual((self.queue(), self.job_ids()), ({(MODE_BATCH, STATE_SUBMITTED): 3}, ["job-1"]))
        self.assertEqual((self.batch.discarded, self.vector_count()), ([], 7))
        self.assert_no_harm()
        self.elapsed = 0.0
        again = self.rag.poll(**self.before(1000.0))
        self.assertEqual((again.stopped, again.stored, self.queue(), self.job_ids(), len(self.paid)), (False, 3, {}, [], 1))

    def test_a_job_whose_results_take_longer_than_the_time_there_is_gets_on_with_every_poll(self):
        self.config(store_rows=2)
        self.flying(6)
        real = self.batch.results

        def slow(job, *, key):
            self.elapsed += 100.0
            yield from real(job, key=key)

        self.batch.results = slow
        polls = 0
        while self.queue():
            polls += 1
            self.assertGreater(self.rag.poll(**self.before(50.0)).stored, 0)
        self.assertEqual((polls, len(self.paid), self.vector_count()), (2, 1, 6))
        self.assert_no_harm()

    def test_a_job_with_many_rows_is_not_downloaded_when_the_time_went_into_loading_them(self):
        self.flying(6)
        self.takes(self.rag.text, "chunks", 20.0)
        read, real = [], self.batch.results
        self.batch.results = lambda job, *, key: read.append(job) or real(job, key=key)
        polled = self.rag.poll(**self.before(50.0))
        self.assertEqual((polled.stopped, polled.retry, polled.stored, read, self.elapsed), (True, 1, 0, [], 60.0))
        self.assertEqual(self.queue(), {(MODE_BATCH, STATE_SUBMITTED): 6})
        self.assert_no_harm()

    def test_a_poll_stops_between_jobs(self):
        self.batch.limits = dataclasses.replace(self.batch.limits, max_inputs=2)
        self.flying(6)
        self.takes(self.vectors, "upsert", 30.0)
        polled = self.rag.poll(**self.before(50.0))
        self.assertEqual((polled.stopped, polled.jobs, polled.completed, polled.stored), (True, 2, 2, 4))
        self.assertEqual(self.job_ids(), ["job-3"])
        self.assertEqual(self.rag.poll(**self.before(50.0)).stored, 2)
        self.assert_no_harm()

    def test_a_job_it_did_not_come_to_is_not_abandoned(self):
        self.batch.limits = dataclasses.replace(self.batch.limits, max_inputs=1)
        self.flying(2)
        self.takes(self.batch, "status", 100.0)
        self.clock.advance(20 * 3600)
        polled = self.rag.poll(**self.before(50.0))
        self.assertEqual((polled.stopped, polled.abandoned, polled.overdue), (True, 0, EmbedReport()))
        self.assertEqual((len(self.job_ids()), self.batch.cancelled), (2, []))

    def test_the_worker_stores_what_it_paid_for_and_buys_nothing_more(self):
        self.vendor.online = False
        for n in range(6):
            self.ingest(f"n{n}", "\n\n".join(f"word{n} part{c}" for c in range(50)), mode=MODE_SYNC)
            self.clock.advance(1)
        self.vendor.online = True
        self.config(store_rows=50, embed_pass_chunks=1000)
        self.takes(self.vendor, "embed", 40.0)
        self.takes(self.vectors, "upsert", 40.0)
        listed, due = [], self.rag.pending.due
        self.rag.pending.due = lambda *args, **kwargs: listed.append(args) or due(*args, **kwargs)
        report = self.rag.embed_pending(**self.before(30.0))
        self.assertEqual(len(listed), 1)
        self.assertEqual((report.stopped, report.items, len(self.paid)), (True, 2, 1))
        self.assertEqual((self.queue(), len(self.writes)), ({(MODE_SYNC, STATE_PENDING): 4}, 2))
        self.assert_no_harm()

    def test_a_sweep_sends_no_job_after_it(self):
        self.batch.limits = dataclasses.replace(self.batch.limits, max_inputs=2)
        for n in range(6):
            self.ingest(f"n{n}", f"word{n}")
            self.clock.advance(1)
        self.takes(self.batch, "submit", 40.0)
        swept = self.rag.sweep(**self.before(60.0))
        self.assertEqual((swept.stopped, swept.jobs, swept.submitted, swept.waiting, swept.failed), (True, 2, 4, 2, 0))
        self.assertEqual(self.queue(), {(MODE_BATCH, STATE_SUBMITTED): 4, (MODE_BATCH, STATE_PENDING): 2})
        self.assert_no_harm()
        self.assertEqual(self.sweep().submitted, 2)

    def test_a_sweep_that_stops_does_not_use_up_the_job_that_finds_out_whether_batches_work(self):
        name = "batch-off:" + self.specs[0].id
        self.rag.pending.hold(name, Hold(self.clock() - 1, 1))
        for n in range(3):
            self.ingest(f"n{n}", f"word{n}")
        self.takes(self.rag.text, "chunks", 40.0)
        self.assertEqual(self.rag.sweep(**self.before(60.0)).jobs, 0)
        self.assertEqual(self.rag.pending.held(name).waits, 1)
        self.assertEqual(self.sweep().jobs, 1)

    def test_a_vendor_without_a_batch_endpoint_has_its_results_stored_all_the_same(self):
        self.vendor.batch = None
        for n in range(6):
            self.ingest(f"n{n}", f"word{n}")
        self.takes(self.vendor, "embed", 100.0)
        swept = self.rag.sweep(**self.before(60.0))
        self.assertEqual((swept.stopped, swept.stored, self.queue()), (True, 6, {}))

    def test_a_deadline_that_is_over_begins_nothing(self):
        self.flying(2)
        self.ingest("later", "words")
        self.ingest("now", "words", mode=MODE_BATCH)
        paid = len(self.paid)
        for call in (self.rag.sweep, self.rag.poll, self.rag.embed_pending):
            self.assertTrue(call(**self.before(0.0)).stopped)
        self.assertEqual((len(self.paid), self.writes), (paid, []))
        self.assert_no_harm()

    def test_without_one_nothing_is_stopped(self):
        self.flying(2)
        self.takes(self.vectors, "upsert", 1e9)
        self.assertEqual((self.sweep().stopped, self.poll().stopped, self.embed_pending().stopped), (False, False, False))
        self.assertEqual(self.vector_count(), 2)


class MemoryGroupsTest(GroupedWriteCases, GroupCase):
    pass


class ContextualGroupsTest(GroupedWriteCases, GroupCase):
    contextual = True


class MemoryDeadlineTest(DeadlineCases, GroupCase):
    pass


class _Sqlite:
    def make_stores(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        db = Database(os.path.join(folder.name, "rag.db"))
        self.addCleanup(db.close)
        return SqlitePending(db, clock=self.clock), SqliteJobs(db)


class SqliteGroupsTest(_Sqlite, GroupedWriteCases, GroupCase):
    pass


class SqliteDeadlineTest(_Sqlite, DeadlineCases, GroupCase):
    pass


class _Dynamo(DynamoCase):
    def make_stores(self):
        name = self.table()
        return DynamoPending(name, client=self.client, clock=self.clock), DynamoJobs(name, client=self.client)


class DynamoGroupsTest(GroupedWriteCases, _Dynamo, GroupCase):
    pass


class DynamoDeadlineTest(DeadlineCases, _Dynamo, GroupCase):
    pass


class DefaultsTest(unittest.TestCase):
    def test_two_hundred_rows_a_write(self):
        self.assertEqual(RagConfig().store_rows, 200)
        self.assertEqual(RagConfig.from_env({"RAG_STORE_ROWS": "50"}).store_rows, 50)


if __name__ == "__main__":
    unittest.main()
