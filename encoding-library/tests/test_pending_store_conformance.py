"""The pending and job stores, each held to the same conformance suite."""
import os
import tempfile
import unittest
from dataclasses import replace

from conformance.pending_store import (
    KIND, START, ConcurrentJobConformance, ConcurrentPendingConformance, JobStoreConformance, PendingStoreConformance, job,
    row,
)
from dynamo_queue_table import DynamoCase

from encoding_library.adapters.dynamo_pending import DynamoJobs, DynamoPending
from encoding_library.adapters.memory import MemoryJobs, MemoryPending
from encoding_library.adapters.sqlite_db import Database
from encoding_library.adapters.sqlite_pending import SqliteJobs, SqlitePending
from encoding_library.core.config import MODE_BATCH, MODE_SYNC
from encoding_library.core.pipeline.stores import PHASE_SUBMITTED, Hold, JobRow


class MemoryPendingTest(PendingStoreConformance, unittest.TestCase):
    adapter = MemoryPending

    def make_pending(self, clock):
        return MemoryPending(clock)


class MemoryJobsTest(JobStoreConformance, unittest.TestCase):
    adapter = MemoryJobs

    def make_jobs(self):
        return MemoryJobs()


class _SqliteCase(unittest.TestCase):
    def database(self) -> Database:
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        db = Database(os.path.join(folder.name, "rag.db"))
        self.addCleanup(db.close)
        return db


class SqlitePendingTest(ConcurrentPendingConformance, PendingStoreConformance, _SqliteCase):
    adapter = SqlitePending

    def make_pending(self, clock):
        self.db = self.database()
        return SqlitePending(self.db, clock=clock)

    def test_the_schema_is_created_once_and_kept(self):
        queued = self.queue("A", "k1")
        again = SqlitePending(self.db, clock=self.clock)
        again.ensure_schema()
        self.assertEqual(again.due(queued.mode, "A", 10), [queued])

    def test_rows_hold_ids_versions_and_times_only(self):
        columns = [r[1] for r in self.db.conn().execute("PRAGMA table_info(rag_pending)")]
        self.assertEqual(columns, ["partition_id", "kind", "item_key", "version", "mode", "state", "queued_at", "job_id",
                                   "attempts", "retry_at"])


class SqliteJobsTest(ConcurrentJobConformance, JobStoreConformance, _SqliteCase):
    adapter = SqliteJobs

    def make_jobs(self):
        self.db = self.database()
        return SqliteJobs(self.db)

    def test_the_schema_is_created_once_and_kept(self):
        self.jobs.put(JobRow("A", job("j1")))
        again = SqliteJobs(self.db)
        again.ensure_schema()
        self.assertEqual(again.of_partition("A"), [JobRow("A", job("j1"))])

    def test_the_queue_and_the_jobs_share_one_file(self):
        pending = SqlitePending(self.db)
        self.assertEqual(pending.counts(), {})
        self.assertEqual(self.jobs.partitions(), [])


class Counted:
    """A DynamoDB client that remembers its calls and can answer in place of the service."""

    def __init__(self, client):
        self._client = client
        self.calls: list[tuple[str, dict]] = []
        self.instead: dict = {}

    def __getattr__(self, name):
        def call(**request):
            self.calls.append((name, request))
            stand_in = self.instead.get(name)
            return stand_in(request) if stand_in else getattr(self._client, name)(**request)

        return call


class SentTwice:
    """A DynamoDB client whose driver does not hear the first answer to a conditional write and sends it again."""

    def __init__(self, client):
        self._client = client
        self.repeated = 0

    def __getattr__(self, name):
        real = getattr(self._client, name)
        if name not in ("put_item", "update_item"):
            return real

        def call(**request):
            if "ConditionExpression" in request:
                try:
                    real(**request)
                except self._client.exceptions.ConditionalCheckFailedException:
                    # That one was answered.
                    raise
                self.repeated += 1
            return real(**request)

        return call


class DynamoPendingSentTwiceTest(PendingStoreConformance, DynamoCase):
    """A write that was made is never reported as one that lost to another worker's."""
    adapter = DynamoPending

    def make_pending(self, clock):
        self.twice = SentTwice(None)
        store = DynamoPending(self.table(), client=self.twice, clock=clock)
        self.twice._client = self.client
        return store

    def test_every_write_with_a_condition_was_repeated(self):
        waiting = self.queue("A", "k1")
        self.assertTrue(self.store.put_back(waiting, attempts=1, retry_at=START))
        self.assertEqual(self.store.mark_submitted([replace(waiting, attempts=1)], "job-1"), 1)
        self.assertEqual(self.store.release("job-1", "A"), 1)
        self.assertEqual(self.twice.repeated, 4)

    def test_a_write_that_did_lose_is_told_from_it(self):
        waiting = self.queue("A", "k1")
        self.assertTrue(self.store.put_back(waiting, attempts=1, retry_at=START))
        self.assertFalse(self.store.put_back(waiting, attempts=1, retry_at=START))
        self.assertFalse(self.store.upsert(waiting))
        self.assertEqual(self.store.mark_submitted([replace(waiting, version=2)], "job-1"), 0)


class DynamoPendingTest(ConcurrentPendingConformance, PendingStoreConformance, DynamoCase):
    adapter = DynamoPending

    def make_pending(self, clock):
        self.name = self.table()
        self.counted = Counted(self.client)
        return DynamoPending(self.name, client=self.counted, clock=clock)

    def test_no_call_scans_and_only_the_sweeps_read_without_the_partition(self):
        rows = [self.queue("A", f"k{n}") for n in range(3)]
        self.store.mark_submitted(rows[:2], "job-1")
        (submitted, _) = self.store.by_job("job-1", "A")
        self.store.put_back(submitted, attempts=1, retry_at=1.0)
        self.store.release("job-1", "A")
        self.store.hold("A", Hold(START))
        self.store.held("A")
        self.store.close("A", KIND, "k0", 1)
        self.store.cancel("A", KIND, "k1")
        self.store.cancel_partition("A")
        self.assertNotIn("scan", {name for name, _ in self.counted.calls})
        for name, request in self.counted.calls:
            if name == "query":
                self.assertIn("#pk = :p", request["KeyConditionExpression"])
                self.assertTrue(request["ConsistentRead"])
        self.counted.calls.clear()
        self.store.due(MODE_BATCH, "A", 5)
        self.store.overdue(self.clock(), "A", 5)
        self.store.partitions_due(MODE_BATCH)
        self.store.partitions_overdue(self.clock())
        self.store.counts()
        self.assertEqual({(name, request["IndexName"]) for name, request in self.counted.calls}, {("query", "queue-index")})

    def test_rows_hold_ids_versions_and_times_only(self):
        queued = self.queue("A", "k1", 3)
        self.store.mark_submitted([queued], "job-1")
        (stored,) = self.table_rows(self.name)
        self.assertRegex(stored.pop("writer")["S"], r"^[0-9a-f]{16}$")
        self.assertEqual(stored, {
            "pk": {"S": "A"}, "sk": {"S": f"item#{KIND}#k1"}, "kind": {"S": KIND}, "itemKey": {"S": "k1"},
            "version": {"N": "3"}, "mode": {"S": MODE_BATCH}, "state": {"S": "submitted"},
            "queuedAt": {"N": "1700000001"}, "queue": {"S": "batch#submitted"},
            "turn": {"S": "A\x1f0001700000001.000000"}, "jobId": {"S": "job-1"},
            "attempts": {"N": "0"}, "retryAt": {"N": "0"}})

    def test_a_queue_longer_than_a_page_is_read_to_its_end(self):
        wide = "k" * 900
        queued = [row("A", f"{n:04}{wide}", queued_at=START + n) for n in range(1300)] + [row("B", "last", queued_at=START)]
        self.store.upsert(queued[0])
        (shape,) = self.table_rows(self.name)
        for start in range(0, len(queued), 25):
            self.client.batch_write_item(RequestItems={self.name: [{"PutRequest": {"Item": {
                **shape, "pk": {"S": one.partition}, "sk": {"S": f"item#{KIND}#{one.key}"}, "itemKey": {"S": one.key},
                "queuedAt": {"N": str(int(one.queued_at))}, "turn": {"S": f"{one.partition}\x1f{one.queued_at:020.6f}"},
            }}} for one in queued[start:start + 25]]})
        self.assertEqual(self.store.counts(), {(MODE_BATCH, "pending"): 1301})
        self.assertEqual(self.store.due(MODE_BATCH, "A", 5000), queued[:1300])
        read = []
        real = self.client.query
        self.counted.instead["query"] = lambda request: read.append(real(**request)) or read[-1]
        self.assertEqual([r.key for r in self.store.due(MODE_BATCH, "B", 5)], ["last"])
        self.assertEqual(self.store.partitions_due(MODE_BATCH), ["A", "B"])
        self.assertEqual(self.store.partitions_overdue(START + 5000), ["A", "B"])
        # One partition's many rows are no reason to read more than a page of them.
        self.assertLess(sum(page["ScannedCount"] for page in read), 210)
        self.store.counts(50)
        self.assertLess(sum(page["ScannedCount"] for page in read), 270)
        del self.counted.instead["query"]
        self.assertEqual(self.store.cancel_partition("A"), 1300)
        self.assertEqual([r.partition for r in self.every()], ["B"])

    def test_deletes_the_service_did_not_take_are_sent_again(self):
        for n in range(3):
            self.queue("A", f"k{n}")
        refused = []

        def once(request):
            (table, requests), = request["RequestItems"].items()
            refused.append(len(requests))
            if len(refused) == 1:
                self.client.batch_write_item(RequestItems={table: requests[:1]})
                return {"UnprocessedItems": {table: requests[1:]}}
            return self.client.batch_write_item(**request)

        self.counted.instead["batch_write_item"] = once
        self.assertEqual(self.store.cancel_partition("A"), 3)
        self.assertEqual(refused, [3, 2])
        self.assertEqual(self.every(), [])

    def test_a_failure_of_the_service_is_raised(self):
        from botocore.exceptions import ClientError

        def throttled(request):
            raise ClientError({"Error": {"Code": "ProvisionedThroughputExceededException", "Message": ""}}, "x")

        self.counted.instead.update(put_item=throttled, update_item=throttled, delete_item=throttled)
        with self.assertRaises(ClientError):
            self.store.upsert(row("A", "k1"))
        with self.assertRaises(ClientError):
            self.store.mark_submitted([row("A", "k1")], "job-1")
        with self.assertRaises(ClientError):
            self.store.close("A", KIND, "k1", 1)

    def test_a_kind_with_the_separator_is_refused(self):
        with self.assertRaises(ValueError):
            self.store.upsert(row("A", "k1", kind="note#x"))


class DynamoJobsSentTwiceTest(JobStoreConformance, DynamoCase):
    adapter = DynamoJobs

    def make_jobs(self):
        name = self.table()
        return DynamoJobs(name, client=SentTwice(self.client))


class DynamoJobsTest(ConcurrentJobConformance, JobStoreConformance, DynamoCase):
    adapter = DynamoJobs

    def make_jobs(self):
        self.name = self.table()
        return DynamoJobs(self.name, client=self.client)

    def test_the_queue_and_the_jobs_share_one_table(self):
        pending = DynamoPending(self.name, client=self.client)
        self.jobs.put(JobRow("A", job("j1")))
        pending.upsert(row("A", "k1"))
        self.assertEqual(pending.counts(), {(MODE_BATCH, "pending"): 1})
        self.assertEqual(len(pending.overdue(START * 2, "A", 10)), 1)
        self.assertEqual(pending.mark_submitted([row("A", "k1")], "j1"), 1)
        self.assertEqual([r.key for r in pending.by_job("j1", "A")], ["k1"])
        self.assertEqual(pending.cancel_partition("A"), 1)
        pending.upsert(row("B", "k1"))
        self.assertEqual((self.jobs.of_partition("A"), self.jobs.partitions()), ([JobRow("A", job("j1"))], ["A"]))
        self.assertEqual(self.jobs.of_partition("B"), [])
        self.assertIs(self.jobs.finish("j1", "A"), True)
        self.assertEqual(pending.counts(), {(MODE_BATCH, "pending"): 1})

    def test_the_index_names_are_the_hosts(self):
        name = self.table(queue_index="byQueue", job_index="byJob")
        pending = DynamoPending(name, client=self.client, queue_index="byQueue", job_index="byJob")
        jobs = DynamoJobs(name, client=self.client, queue_index="byQueue", job_index="byJob")
        jobs.put(JobRow("A", job("j1")))
        self.assertEqual(jobs.partitions(), ["A"])
        queued = row("A", "k1", mode=MODE_SYNC, queued_at=START)
        pending.upsert(queued)
        self.assertEqual(pending.due(MODE_SYNC, "A", 5), [queued])
        pending.mark_submitted([queued], "j1")
        self.assertEqual(pending.release("j1", "A"), 1)
        self.assertIs(jobs.finish("j1", "A"), True)

    def test_a_row_holds_what_the_vendor_needs_and_nothing_else(self):
        self.jobs.put(JobRow("A", job("j1", extra={"batch_id": "b1", "input_file_id": "f1"}), PHASE_SUBMITTED))
        (stored,) = self.table_rows(self.name)
        self.assertEqual(sorted(stored), ["attempts", "extra", "inputCount", "model", "phase", "pk", "queue", "refused",
                                          "retryAt", "sk", "submittedAt", "turn", "vendor"])


if __name__ == "__main__":
    unittest.main()
