"""No call to a cluster takes longer than it may: each request has a limit,
the attempts of one share it, a read ends by the host's deadline and a write
soon after it, and a cluster that has frozen is given up."""
import asyncio
import itertools
import os
import signal
import subprocess
import sys
import time
import unittest
from unittest import mock

from conformance.fake_milvus import FakeMilvus
from pipeline_case import HOUR, SMALL, PipelineCase, once

from encoding_library.adapters import zilliz_requests
from encoding_library.adapters.zilliz import ZillizVectors
from encoding_library.core.config import MODE_BATCH, MODE_SYNC, RagConfig
from encoding_library.core.net.time_limit import seconds_left, time_limit
from encoding_library.core.pipeline import batch as pipeline_batch
from encoding_library.core.registry import ModelSpec
from encoding_library.core.types import ChunkRef, VectorRow
from encoding_library.utils import retry, vector_db

SPEC = ModelSpec(id="voyage/voyage-4-large", vendor="voyage", name="voyage-4-large", dims=2, max_tokens=100)
ROWS = [VectorRow(f"n{n}", 0, [1.0, 0.0], text="a text", made_from="mark") for n in range(3)]
READS = {
    "search": lambda index: index.search("P", SPEC, [1.0, 0.0], kinds=["memory"]),
    "texts": lambda index: index.texts("P", [ChunkRef("P", "memory", "n1", 0)], SPEC),
    "versions": lambda index: index.versions("P", SPEC, "memory", ["n1"]),
    "holds": lambda index: index.holds("P", SPEC, "memory", "n1", "mark", 1),
    "keys": lambda index: index.keys("P", "memory"),
    "count": lambda index: index.count("P", SPEC, "memory"),
    "describe": lambda index: index.describe("memory", SPEC, partition="P"),
}
WRITES = {
    "ready": lambda index: index.ready("P", SPEC),
    "upsert": lambda index: index.upsert("P", "memory", SPEC, ROWS),
    "delete": lambda index: index.delete("P", "memory", keys=["n1"]),
    "delete of a partition": lambda index: index.delete("P"),
}


class Time:
    """time.monotonic, for a cluster that takes `takes` seconds over every request."""

    def __init__(self, client, takes=0.0):
        self.at, self.client, self.takes, self.asked = 1000.0, client, takes, []

    def monotonic(self):
        return self.at

    def sleep(self, seconds):
        self.at += seconds

    def left(self, seconds):
        end = self.at + seconds
        return lambda: end - self.at

    def __getattr__(self, name):
        method = getattr(self.client, name)
        if name in ("create_schema", "prepare_index_params"):
            return method

        def request(*args, timeout, **kwargs):
            self.asked.append((name, timeout))
            self.at += min(self.takes, timeout)
            if self.takes > timeout:
                raise TimeoutError("deadline exceeded")
            return method(*args, **kwargs)

        return request


class RequestsInTimeTest(unittest.TestCase):
    LIMIT = 4.0

    def setUp(self):
        self.time = Time(FakeMilvus())
        self.index = ZillizVectors(lambda partition: self.time, timeout_seconds=self.LIMIT, load_wait_seconds=30.0,
                                   insert_batch=1)
        patch = mock.patch.object(zilliz_requests, "time", self.time)
        patch.start()
        self.addCleanup(patch.stop)

    def written(self):
        self.index.upsert("P", "memory", SPEC, ROWS)
        self.time.asked.clear()

    def test_every_request_has_the_limit(self):
        self.index.upsert("P", "memory", SPEC, ROWS)
        self.assertEqual(dict(self.time.asked)["create_collection"], 30.0)
        for name, call in {**READS, **WRITES}.items():
            with self.subTest(name):
                self.written()
                call(self.index)
                self.assertTrue(self.time.asked)
                self.assertEqual({seconds for _, seconds in self.time.asked}, {self.LIMIT})

    def test_a_read_ends_by_the_deadline(self):
        for name, call in READS.items():
            with self.subTest(name):
                self.written()
                with time_limit(self.time.left(1.5)):
                    call(self.index)
                self.assertEqual({seconds for _, seconds in self.time.asked}, {1.5})
                self.time.asked.clear()
                with time_limit(self.time.left(0.0)), self.assertRaises(TimeoutError):
                    call(self.index)
                self.assertEqual(self.time.asked, [])

    def test_what_a_write_takes_goes_on_for_one_limit_after_the_deadline(self):
        for name, call in WRITES.items():
            with self.subTest(name):
                self.written()
                with time_limit(self.time.left(-1.0)):
                    call(self.index)
                self.assertEqual({seconds for _, seconds in self.time.asked}, {self.LIMIT - 1.0})
                self.time.asked.clear()
                with time_limit(self.time.left(-self.LIMIT)), self.assertRaises(TimeoutError):
                    call(self.index)
                self.assertEqual(self.time.asked, [])

    def test_a_slow_cluster_takes_no_longer_in_all(self):
        """Every request is answered within its limit, and there are many."""
        for left, most, calls in ((6.0, 6.0, READS), (6.0, 6.0 + self.LIMIT, WRITES)):
            for name, call in calls.items():
                with self.subTest(name):
                    self.setUp()
                    self.written()
                    self.time.takes = 3.5
                    began = self.time.at
                    with time_limit(self.time.left(left)):
                        try:
                            for _ in range(5):
                                call(self.index)
                        except TimeoutError:
                            pass
                    self.assertLessEqual(self.time.at - began, most)

    def test_a_loading_collection_is_not_waited_for_past_it(self):
        class Loading(Exception):
            code = zilliz_requests.NOT_LOADED

        self.written()
        began = self.time.at
        with mock.patch.object(self.time.client, "delete", side_effect=Loading), time_limit(self.time.left(2.0)):
            with self.assertRaises((Loading, TimeoutError)):
                self.index.delete("P", "memory", keys=["n1"])
        self.assertLessEqual(self.time.at - began, 2.0 + self.LIMIT)

    def test_a_client_is_made_within_the_limit(self):
        given = []

        def client_for(partition):
            given.append(seconds_left())
            return self.time

        index = ZillizVectors(client_for, timeout_seconds=self.LIMIT)
        index.count("P", SPEC, "memory")
        with time_limit(self.time.left(1.5)):
            index.count("P", SPEC, "memory")
            index.upsert("P", "memory", SPEC, ROWS)
        self.assertEqual(given, [4.0, 1.5, 4.0])
        with time_limit(self.time.left(0.0)), self.assertRaises(TimeoutError):
            index.count("P", SPEC, "memory")
        self.assertEqual(len(given), 3)

    def test_a_client_that_connects_when_it_is_first_asked_has_the_requests_limit(self):
        given = []
        client = vector_db._OpenedOnUse(lambda: given.append(seconds_left()) or self.time)
        with time_limit(self.time.left(1.5)):
            ZillizVectors(lambda partition: client, timeout_seconds=self.LIMIT).delete("P", "memory")
        self.assertEqual(given, [self.LIMIT])

    def test_the_limit_is_the_configurations_and_above_zero(self):
        self.assertEqual(ZillizVectors(lambda partition: None)._requests.timeout_seconds, RagConfig().vector_timeout_seconds)
        for seconds in (0, -1):
            with self.assertRaises(ValueError):
                ZillizVectors(lambda partition: None, timeout_seconds=seconds)


class PassInTimeTest(PipelineCase):
    """The workers' passes over a cluster that is slow or answers nothing."""
    KINDS = ("conversation", "instruction", "memory", "part")
    LIMIT = 10.0

    def make_vectors(self, takes):
        self.time = Time(FakeMilvus())
        for patch in (mock.patch.object(zilliz_requests, "time", self.time),
                      mock.patch.object(pipeline_batch, "_timer", self.time.monotonic)):
            patch.start()
            self.addCleanup(patch.stop)
        self.rag.vectors = ZillizVectors(lambda partition: self.time, timeout_seconds=self.LIMIT)
        for kind in self.KINDS:
            self.rag.register_kind(kind)
            # The collection is there: making one is the one write that may take longer.
            self.rag.vectors.upsert("other", kind, SMALL, [VectorRow("x", 0, [1.0] * SMALL.dims)])
        self.time.takes = takes

    def finished(self):
        self.sweep()
        for job in self.batch.submitted:
            self.batch.complete(job.job_id)

    def stored(self):
        return sum(self.rag.vectors.count("A", SMALL, kind) for kind in self.KINDS)

    def test_a_pass_ends_one_limit_after_its_deadline_and_loses_nothing(self):
        for mode, takes, late in itertools.product((MODE_SYNC, MODE_BATCH), (0.0, 1.0, 3.5, 9.0, 1000.0), (0.0, 25.0, 40.0)):
            with self.subTest(mode=mode, takes=takes, late=late):
                self.doCleanups()
                self.setUp()
                self.make_vectors(takes)
                self.vendor.online = False
                for kind in self.KINDS:
                    self.ingest("n1", f"word of a {kind}", kind=kind, mode=mode)
                self.vendor.online = True
                self.finished()
                asked = (self.vendor, "embed") if mode == MODE_SYNC else (self.batch, "results")
                began = self.time.at
                # A vendor is given no longer than the deadline.
                once(*asked, lambda: self.time.sleep(max(0.0, min(late, began + 40.0 - self.time.at))))
                getattr(self.rag, "embed_pending" if mode == MODE_SYNC else "poll")(
                    targets=self.target_of, now=self.clock(), deadline=self.clock() + 40.0)
                self.assertLessEqual(self.time.at - began, 40.0 + self.LIMIT)
                self.assertEqual({row.attempts for row in self.every_row()} - {0}, set())
                self.time.takes = 0.0
                if takes == 0.0:
                    # What came at the last moment is not lost.
                    self.assertEqual(self.stored(), len(self.KINDS))
                for _ in range(3):
                    self.clock.advance(HOUR)
                    self.finished()
                    self.poll()
                    self.embed_pending()
                self.assertEqual((self.stored(), self.queue()), (len(self.KINDS), {}))


class AttemptsInTimeTest(unittest.TestCase):
    """What utils.retry makes of a limit."""

    def setUp(self):
        self.time = Time(None)
        patch = mock.patch.object(retry, "time", self.time)
        patch.start()
        self.addCleanup(patch.stop)
        self.given = []

    def proxy(self, takes, *, fails=99, **policy):
        test = self

        class Client:
            def search(self, **kwargs):
                seconds = kwargs.get("timeout")
                test.given.append(seconds)
                test.time.at += takes if seconds is None else min(takes, seconds)
                if len(test.given) <= fails:
                    raise OSError("closed")
                return "hits"

            async def asearch(self, **kwargs):
                return self.search(**kwargs)

        return retry.RetryingProxy(Client(), operation="milvus", **{"max_attempts": 4, "base_delay": 1.0, **policy})

    def test_the_attempts_of_a_call_share_its_time(self):
        for takes in (0.0, 0.7, 3.0, 50.0):
            with self.subTest(takes=takes):
                self.given.clear()
                began = self.time.at
                with self.assertRaises(OSError):
                    self.proxy(takes).search(timeout=5.0)
                self.assertLessEqual(self.time.at - began, 5.0)
                self.assertEqual(self.given[0], 5.0)
                self.assertEqual(self.given, sorted(self.given, reverse=True))
                self.assertGreater(self.given[-1], 0.0)
        self.assertEqual(len(self.given), 1)

    def test_a_call_that_works_the_second_time_is_answered(self):
        self.assertEqual(self.proxy(0.5, fails=1).search(timeout=5.0), "hits")
        self.assertEqual(len(self.given), 2)

    def test_a_call_without_a_limit_has_all_its_attempts(self):
        with self.assertRaises(OSError):
            self.proxy(50.0).search()
        self.assertEqual(self.given, [None] * 4)

    def test_an_async_call_keeps_its_own(self):
        proxy = self.proxy(0.0, fails=1, base_delay=0.0)
        self.assertEqual(asyncio.run(proxy.asearch(timeout=5.0)), "hits")
        self.assertEqual(self.given, [5.0, 5.0])

    def test_connecting_ends_within_the_limit(self):
        import pymilvus

        given = []

        def refuse(uri, token, timeout, secure):
            given.append(timeout)
            self.time.at += max(0.0, timeout)
            raise OSError("closed")

        with mock.patch.object(pymilvus, "MilvusClient", refuse):
            for limit, first in ((4.0, 4.0), (60.0, vector_db.CONNECT_SECONDS)):
                with self.subTest(limit=limit):
                    given.clear()
                    began = self.time.at
                    with time_limit(self.time.left(limit)), self.assertRaises(OSError):
                        vector_db._cached_milvus_client("http://cluster.invalid", "a-token")
                    self.assertEqual(given[0], first)
                    self.assertLessEqual(self.time.at - began, limit)


class FrozenClusterTest(unittest.TestCase):
    """A server that stops after a client has connected: its sockets stay open, and nothing answers."""
    LIMIT = 1.0

    def setUp(self):
        self.server = subprocess.Popen([sys.executable, os.path.join(os.path.dirname(__file__), "frozen_cluster_server.py")],
                                       stdout=subprocess.PIPE, text=True)
        self.addCleanup(self.server.stdout.close)
        self.addCleanup(self.server.wait)
        self.addCleanup(self.server.kill)
        self.address = f"http://127.0.0.1:{int(self.server.stdout.readline())}"
        self.addCleanup(vector_db._milvus_cache.clear)
        self.index = ZillizVectors(
            lambda partition: vector_db._own_client(partition, self.address, "a-token", record_usage=False),
            timeout_seconds=self.LIMIT)

    def freeze(self):
        os.kill(self.server.pid, signal.SIGSTOP)
        # The signal is only on its way: until the process has stopped, a thread of it can still answer.
        _, status = os.waitpid(self.server.pid, os.WUNTRACED)
        self.assertTrue(os.WIFSTOPPED(status))

    def ends(self, call, most):
        began = time.monotonic()
        with self.assertRaises(Exception):
            call()
        self.assertLess(time.monotonic() - began, most)

    def test_a_call_to_it_ends(self):
        self.assertEqual(self.index.count("P", SPEC, "memory"), 0)
        self.freeze()
        self.ends(lambda: self.index.count("P", SPEC, "memory"), 4 * self.LIMIT)
        self.ends(lambda: self.index.delete("P", "memory"), 4 * self.LIMIT)

    def test_connecting_to_it_ends(self):
        self.freeze()
        self.ends(lambda: self.index.count("P", SPEC, "memory"), 4 * self.LIMIT)


if __name__ == "__main__":
    unittest.main()
