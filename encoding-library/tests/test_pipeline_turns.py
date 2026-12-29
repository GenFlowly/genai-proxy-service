"""Customers take turns: how many items one has waiting is no reason for another's to wait."""
import os
import tempfile
import unittest
from collections import Counter

from dynamo_queue_table import DynamoCase
from pipeline_case import HOUR, KIND, LATE, SMALL, PipelineCase

from encoding_library.adapters.dynamo_pending import DynamoJobs, DynamoPending
from encoding_library.adapters.sqlite_db import Database
from encoding_library.adapters.sqlite_pending import SqliteJobs, SqlitePending
from encoding_library.core import metrics
from encoding_library.core.config import MODE_BATCH, MODE_SYNC, ConfigError, RagConfig
from encoding_library.core.embed.protocol import EmbeddingError
from encoding_library.core.pipeline.batch import EmbedReport, _apportion, _Run
from encoding_library.core.pipeline.stores import Hold
from encoding_library.core.types import EmbedTarget


class TurnsCase(PipelineCase):
    def setUp(self):
        super().setUp()
        for partition in "BCD":
            self.targets[partition] = EmbedTarget(SMALL.id, f"key-{partition.lower()}")

    def queue_up(self, partition, count, *, mode=MODE_BATCH, text="word"):
        for n in range(count):
            self.ingest(f"{partition}{n}", text, partition=partition, mode=mode)
        self.clock.advance(1)

    def configured(self, **config):
        self.rag = self.make_rag(config=RagConfig(**config))

    def listed(self):
        """How many rows the queue hands out from now on, by partition."""
        rows, pending = Counter(), self.rag.pending
        for name in ("due", "overdue"):
            real = getattr(pending, name)

            def listing(first, partition, limit, *, now=None, real=real):
                found = real(first, partition, limit, now=now)
                rows[partition] += len(found)
                return found

            setattr(pending, name, listing)
        return rows

    def sent(self):
        """The inputs of the jobs sent, by the partition they were for."""
        inputs = Counter()
        for row in self.every_job():
            inputs[row.partition] += row.job.input_count
        return inputs


class BacklogTest(TurnsCase):
    """One item of a customer behind 20,000 of another's, all of them older."""
    MANY = 20_000

    def setUp(self):
        super().setUp()
        self.vendor.online = False

    def wait(self, mode):
        self.queue_up("A", self.MANY, mode=mode)
        self.queue_up("B", 1, mode=mode, text="hello")
        self.vendor.online = True

    def test_a_batch_item_goes_out_in_the_next_sweep(self):
        self.wait(MODE_BATCH)
        read = self.listed()
        swept = self.sweep()
        self.assertEqual(self.sent(), {"A": 1000, "B": 1})
        self.assertEqual((swept.jobs, swept.submitted, swept.due), (2, 1001, 1001))
        self.assertLessEqual(read["A"], 1000)

    def test_a_sync_item_is_embedded_in_the_next_pass(self):
        self.wait(MODE_SYNC)
        report = self.embed_pending()
        self.assertEqual(self.vector_count("B"), 1)
        self.assertEqual((report.chunks, self.vector_count("A")), (256, 255))

    def test_an_item_over_the_cutoff_is_embedded_in_the_next_poll(self):
        self.wait(MODE_BATCH)
        self.clock.advance(LATE)
        self.assertEqual(self.poll().overdue, EmbedReport(items=256, chunks=256))
        self.assertEqual((self.vector_count("A"), self.vector_count("B")), (255, 1))

    def test_a_customer_without_a_target_costs_no_row(self):
        self.wait(MODE_BATCH)
        del self.targets["A"]
        read = self.listed()
        swept = self.sweep()
        self.assertEqual((self.sent(), swept.passed_over, swept.waiting), ({"B": 1}, 1, 0))
        self.clock.advance(LATE)
        self.assertEqual(self.poll().overdue.passed_over, 1)
        self.assertEqual(self.embed_pending(mode=MODE_BATCH).passed_over, 1)
        self.assertEqual(read["A"], 0)
        # The size of the queue is told up to what a pass takes.
        (sizes,) = [values for (name, labels), values in self.sink.observations.items()
                    if name == metrics.PENDING_ITEMS and ("state", "pending") in labels]
        self.assertEqual(set(sizes), {self.rag.config.sweep_max_items})


class TurnsCases:
    def test_one_on_hold_costs_no_row_either(self):
        self.queue_up("A", 5)
        self.queue_up("B", 1)
        self.rag.pending.hold("A", Hold(self.clock() + HOUR, 1, "key_rejected"))
        read = self.listed()
        self.assertEqual((self.sweep().passed_over, self.sent(), read), (1, {"B": 1}, {"B": 1}))

    def test_what_one_does_not_need_goes_to_the_others_in_one_job_each(self):
        self.configured(sweep_max_items=100)
        for partition, count in (("A", 200), ("B", 10), ("C", 25), ("D", 150)):
            self.queue_up(partition, count)
        self.assertEqual(self.sweep().submitted, 100)
        sent = self.sent()
        self.assertEqual((sent["B"], sent["C"], sent["A"] + sent["D"]), (10, 25, 65))
        self.assertLessEqual(abs(sent["A"] - sent["D"]), 1)
        self.assertEqual(len(self.batch.submitted), 4)

    def test_a_pass_takes_no_more_of_one_than_its_limit(self):
        self.configured(partition_max_items=7)
        self.queue_up("A", 20)
        self.queue_up("B", 3)
        self.sweep()
        self.assertEqual(self.sent(), {"A": 7, "B": 3})
        self.sweep()
        self.assertEqual(self.sent(), {"A": 14, "B": 3})

    def test_so_do_a_synchronous_pass_and_the_cutoff(self):
        self.configured(partition_max_items=7)
        self.vendor.online = False
        self.queue_up("A", 20, mode=MODE_SYNC)
        self.queue_up("B", 3)
        self.vendor.online = True
        self.assertEqual((self.embed_pending().items, self.vector_count("A")), (7, 7))
        self.clock.advance(LATE)
        self.assertEqual(self.poll().overdue.items, 10)
        self.assertEqual((self.vector_count("A"), self.vector_count("B")), (14, 3))

    def test_items_no_batch_can_help_leave_the_overdue_ones_of_others_their_turn(self):
        self.configured(embed_pass_chunks=10)
        self.queue_up("B", 3)
        del self.targets["B"]
        self.clock.advance(LATE)
        self.queue_up("A", 40)
        self.sweep()

        def unreadable(job, *, key):
            raise EmbeddingError("redirected")

        self.batch.results = unreadable
        self.batch.complete(self.batch.submitted[-1].job_id)
        self.targets["B"] = EmbedTarget(SMALL.id, "key-b")
        self.assertEqual(self.poll().overdue.items, 10)
        self.assertEqual((self.vector_count("A"), self.vector_count("B")), (7, 3))

    def test_a_poll_looks_at_so_many_jobs_of_one(self):
        self.configured(partition_max_items=2)
        for n in range(4):
            self.ingest(f"a{n}", "word")
            self.sweep()
        self.queue_up("B", 1)
        self.sweep()
        self.assertEqual(self.poll().running, 3)

    def test_more_customers_than_a_pass_takes_items_all_come_to_their_turn(self):
        self.configured(sweep_max_items=10)
        for n in range(30):
            self.targets[f"P{n:02}"] = EmbedTarget(SMALL.id, "key")
            self.queue_up(f"P{n:02}", 1)
        asked = []
        target_of = self.target_of
        self.target_of = lambda partition: asked.append(partition) or target_of(partition)
        for sweeps in (1, 2, 3):
            asked.clear()
            self.assertEqual(self.sweep().submitted, 10)
            self.assertEqual(len(asked), 10)
            self.assertEqual(len(self.every_job()), 10 * sweeps)
            self.clock.advance(1)

    def test_a_pass_takes_what_it_may_however_it_divides(self):
        """Every number of customers and of rows a pass takes, with rows enough and with too few."""
        for each in (1, 3, 9):
            for customers in (1, 2, 3, 4):
                self.setUp()
                for partition in "ABCD"[:customers]:
                    self.queue_up(partition, each)
                for limit in range(1, 14):
                    with self.subTest(each=each, customers=customers, limit=limit):
                        read = self.listed()
                        found = _apportion(_Run.of(self.rag, self.target_of, self.clock(), None), "ABCD"[:customers],
                                           lambda partition: True,
                                           lambda partition, most: self.rag.pending.due(MODE_BATCH, partition, most), limit)
                        taken = [len(rows) for rows in found.values()]
                        self.assertEqual(sum(taken), min(limit, each * customers))
                        self.assertEqual(len(found), min(limit, customers))
                        self.assertLessEqual(max(taken) - min(taken), 1)
                        self.assertLessEqual(sum(read.values()), 2 * limit)

    def test_the_ones_whose_rows_never_move_do_not_keep_a_place(self):
        """Ten of twelve customers whose every sweep fails, and room for four a pass."""
        self.configured(sweep_max_items=4)
        names = [f"P{n:02}" for n in range(12)]
        for name in names:
            self.targets[name] = EmbedTarget(SMALL.id, name)
            self.queue_up(name, 1)
        real = self.batch.submit

        def submit(inputs, *, key, **kwargs):
            if key < "P10":
                raise EmbeddingError("bad_request")
            return real(inputs, key=key, **kwargs)

        self.batch.submit = submit
        for sweeps in range(100):
            self.sweep()
            self.clock.advance(1)
            if len(self.batch.submitted) == 2:
                break
        self.assertLess(sweeps, 40)

    def test_a_budget_is_shared_and_what_is_left_of_it_used(self):
        self.vendor.online = False
        for partition, count in (("A", 40), ("B", 2), ("C", 40)):
            self.queue_up(partition, count, mode=MODE_SYNC)
        self.vendor.online = True
        self.assertEqual(self.embed_pending(limit=30).chunks, 30)
        self.assertEqual(self.vector_count("B"), 2)
        self.assertGreaterEqual(min(self.vector_count("A"), self.vector_count("C")), 9)

    def test_a_long_item_of_one_does_not_keep_the_others_from_the_pass(self):
        self.vendor.online = False
        self.ingest("long", "\n\n".join(f"word{n}" for n in range(60)), mode=MODE_SYNC)
        self.queue_up("A", 40, mode=MODE_SYNC)
        for partition in "BCD":
            self.queue_up(partition, 1, mode=MODE_SYNC)
        self.vendor.online = True
        passes = 0
        while any(self.vector_count(partition) == 0 for partition in "BCD"):
            self.embed_pending(limit=50)
            self.clock.advance(1)
            passes += 1
        self.assertLessEqual(passes, 3)

    def test_one_whose_vendor_fails_loses_its_turns_only(self):
        self.vendor.online = False
        for partition in "AB":
            self.queue_up(partition, 30, mode=MODE_SYNC)
        self.vendor.online = True
        real = self.vendor.embed

        def embed(texts, *, key, **kwargs):
            if key == "key-a":
                raise EmbeddingError("rate_limited", retriable=True)
            return real(texts, key=key, **kwargs)

        self.vendor.embed = embed
        report = self.embed_pending(limit=20)
        self.assertEqual((report.items, self.vector_count("B")), (20, 20))
        self.assertEqual({row.attempts for row in self.every_row()}, {0})


class MemoryTurnsTest(TurnsCases, TurnsCase):
    pass


class ContextualTurnsTest(TurnsCases, TurnsCase):
    contextual = True


class SqliteTurnsTest(TurnsCases, TurnsCase):
    def make_stores(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        db = Database(os.path.join(folder.name, "rag.db"))
        self.addCleanup(db.close)
        return SqlitePending(db, clock=self.clock), SqliteJobs(db)


class DynamoTurnsTest(TurnsCases, DynamoCase, TurnsCase):
    def make_stores(self):
        self.name = self.table()
        return DynamoPending(self.name, client=self.client, clock=self.clock), DynamoJobs(self.name, client=self.client)

    def test_a_backlog_without_a_target_is_not_read(self):
        """Read, at what the table charges for: rows looked at, not rows handed out."""
        self.ingest("a", "word")
        (shape,) = self.table_rows(self.name)
        many = [{"PutRequest": {"Item": {**shape, "sk": {"S": f"item#{KIND}#{n:05}"}, "itemKey": {"S": f"{n:05}"}}}}
                for n in range(5000)]
        for start in range(0, len(many), 25):
            self.client.batch_write_item(RequestItems={self.name: many[start:start + 25]})
        self.queue_up("B", 1)
        del self.targets["A"]
        looked = []
        self.client.meta.events.register("after-call.dynamodb.Query", self.count(looked), unique_id="turns")
        self.addCleanup(self.client.meta.events.unregister, "after-call.dynamodb.Query", unique_id="turns")
        self.rag.config = RagConfig(sweep_max_items=100)
        self.assertEqual(self.sweep().submitted, 1)
        self.assertLess(sum(looked), 400)
        looked.clear()
        self.clock.advance(LATE)
        self.poll()
        self.assertLess(sum(looked), 400)

    @staticmethod
    def count(looked):
        def after_call(parsed, **kwargs):
            looked.append(parsed.get("ScannedCount", 0))

        return after_call


class ConfigurationTest(unittest.TestCase):
    def test_the_limit_of_a_customer(self):
        self.assertEqual(RagConfig.from_env({"RAG_PARTITION_MAX_ITEMS": "5"}).partition_max_items, 5)
        with self.assertRaises(ConfigError):
            RagConfig.from_env({"RAG_PARTITION_MAX_ITEMS": "0"})


if __name__ == "__main__":
    unittest.main()
