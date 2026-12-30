"""core.net.time_limit, and what the vendors' adapters make of it: no request
goes on past it, and what it cuts is told from a vendor that is away."""
import math
import threading
import unittest
from unittest import mock

from conformance.batch_embedder import KEY, NOW, TEXTS, inputs_for
from conformance.fake_batch_vendor import FakeOpenAIBatches, FakeVoyageBatches
from conformance.timed_vendor import Timed, with_embeddings

from encoding_library.adapters._hosted import LEAST_SECONDS_LONG
from encoding_library.adapters.openai import OpenAIVendor
from encoding_library.adapters.openai_batch import OpenAIBatch
from encoding_library.adapters.voyage import VoyageVendor
from encoding_library.adapters.voyage_batch import VoyageBatch
from encoding_library.core.embed.protocol import INPUT_QUERY, BatchState, EmbeddingError
from encoding_library.core.net.time_limit import LEAST_SECONDS, OutOfTime, keep_back, seconds_left, time_limit
from encoding_library.core.registry import ModelSpec

DIMS = 8


class TimeLimitTest(unittest.TestCase):
    def test_there_is_none_outside_and_the_shorter_one_holds_inside(self):
        self.assertEqual(seconds_left(), math.inf)
        with time_limit(lambda: 50.0):
            for inner, left in ((20.0, 20.0), (90.0, 50.0)):
                with time_limit(lambda: inner):
                    self.assertEqual(seconds_left(), left)
                self.assertEqual(seconds_left(), 50.0)
        with self.assertRaises(KeyError), time_limit(lambda: 1.0):
            raise KeyError()
        self.assertEqual(seconds_left(), math.inf)

    def test_a_step_leaves_time_to_the_ones_after_it(self):
        with keep_back(2.0):
            self.assertEqual(seconds_left(), math.inf)
        with time_limit(lambda: 8.0):
            with keep_back(2.0):
                self.assertEqual(seconds_left(), 6.0)
                with keep_back(0.5):
                    self.assertEqual(seconds_left(), 5.5)
            self.assertEqual(seconds_left(), 8.0)

    def test_it_is_the_callers_own(self):
        seen = []
        with time_limit(lambda: 5.0):
            other = threading.Thread(target=lambda: seen.append(seconds_left()))
            other.start()
            other.join()
        self.assertEqual(seen, [math.inf])


class HostedTimeLimitCases:
    server_class: type
    vendor_class: type
    batch_class: type

    def setUp(self):
        name = self.server_class.vendor
        self.spec = ModelSpec(f"{name}/m", name, "voyage-4-large" if name == "voyage" else "text-embedding-3-large", DIMS,
                              8000, batch_capable=True)
        self.server = with_embeddings(self.server_class)(dims=DIMS, key=KEY)
        self.line = Timed(self.server)
        self.vendor, self.batch = self.adapters()

    def adapters(self, **options):
        options = {"backoff": 0, **options}
        return (self.vendor_class(self.line, **options),
                self.batch_class(self.line, clock=lambda: NOW, transfer_timeout=300.0, **options))

    def within(self, seconds):
        ends = self.line.at + seconds
        return time_limit(lambda: ends - self.line.at)

    def submit(self):
        return self.batch.submit(inputs_for(TEXTS), spec=self.spec, key=KEY, job_id="job")

    def embed(self):
        return self.vendor.embed(["a text"], spec=self.spec, key=KEY)

    def query(self):
        return self.vendor.embed(["a question"], spec=self.spec, key=KEY, input_type=INPUT_QUERY)

    def finished(self):
        job = self.submit()
        self.server.finish("batch-1")
        return job

    def out_of_time(self, call, seconds, *, cut):
        """The call ends within the seconds, without an answer and without blame."""
        began = self.line.at
        with self.within(seconds), self.assertRaises(OutOfTime) as caught:
            call()
        self.assertLessEqual(self.line.at - began, seconds)
        self.assertEqual((caught.exception.cut, caught.exception.code, caught.exception.retriable),
                         (cut, "out_of_time", False))
        return caught.exception

    def test_each_request_has_the_time_that_is_left(self):
        with self.within(40.0):
            job = self.submit()
        # The transfer's own limit is 300 seconds, any other's 60.
        self.assertEqual([timeout for _, _, timeout in self.line.asked], [40.0, 39.0])
        self.server.finish("batch-1")
        self.line.asked.clear()
        with self.within(200.0):
            self.assertIs(self.batch.status(job, key=KEY), BatchState.COMPLETED)
            self.assertEqual(len(list(self.batch.results(job, key=KEY))), len(TEXTS))
            self.embed()
        self.assertEqual([timeout for _, _, timeout in self.line.asked], [60.0, 60.0, 198.0, 60.0])

    def test_what_hangs_is_cut_at_the_limit(self):
        job = self.finished()
        self.line.hangs = lambda method, path: True
        for call in (self.embed, lambda: list(self.batch.results(job, key=KEY)), lambda: self.batch.status(job, key=KEY),
                     lambda: self.batch.cancel(job, key=KEY)):
            for seconds in (20.0, 60.0, 100.0, 170.0):
                with self.subTest(seconds=seconds):
                    self.out_of_time(call, seconds, cut=True)
        began = self.line.at
        with self.within(100.0):
            self.assertIs(self.batch.discard(job, key=KEY), False)
        self.assertLessEqual(self.line.at - began, 100.0)

    def test_what_hangs_past_its_own_limit_is_a_vendor_that_is_away(self):
        self.line.hangs = lambda method, path: True
        with self.within(1000.0), self.assertRaises(EmbeddingError) as caught:
            self.embed()
        self.assertEqual((caught.exception.code, self.line.at), ("unavailable", 180.0))

    def test_a_vendor_that_is_away_is_told_from_the_limit(self):
        def refused(*args, **kwargs):
            raise EmbeddingError("unavailable", "ConnectError", retriable=True)

        self.line.request = refused
        with self.within(20.0), self.assertRaises(EmbeddingError) as caught:
            self.embed()
        self.assertEqual(caught.exception.code, "unavailable")

    def test_nothing_is_begun_that_would_be_cut(self):
        job = self.finished()
        self.line.asked.clear()
        self.out_of_time(self.embed, LEAST_SECONDS_LONG - 0.5, cut=False)
        self.out_of_time(self.submit, LEAST_SECONDS_LONG - 0.5, cut=False)
        self.out_of_time(lambda: self.batch.status(job, key=KEY), LEAST_SECONDS - 0.5, cut=False)
        self.assertEqual((self.line.asked, len(self.server.batches)), ([], 1))
        # The results themselves: what the job is is asked for before them.
        self.out_of_time(lambda: list(self.batch.results(job, key=KEY)), LEAST_SECONDS_LONG, cut=False)
        self.assertEqual(len(self.line.asked), 1)

    def test_a_query_is_asked_in_the_time_a_chat_waits_for_its_memories(self):
        for seconds in (LEAST_SECONDS + 0.5, 8.0, LEAST_SECONDS_LONG - 0.5):
            with self.subTest(seconds=seconds):
                self.line.asked.clear()
                with self.within(seconds):
                    self.assertEqual(len(self.query().vectors), 1)
                self.assertEqual([timeout for _, _, timeout in self.line.asked], [seconds])
        self.line.asked.clear()
        self.out_of_time(self.query, LEAST_SECONDS - 0.5, cut=False)
        self.assertEqual(self.line.asked, [])

    def test_no_wait_for_another_try_outlasts_it(self):
        self.vendor, _ = self.adapters(backoff=4.0)
        self.line.hangs = lambda method, path: True
        waited = []

        def sleep(seconds):
            waited.append(seconds)
            self.line.at += seconds

        with mock.patch("encoding_library.utils.retry.time.sleep", sleep):
            for seconds in (30.0, 62.0, 66.0, 80.0, 130.0, 150.0):
                with self.subTest(seconds=seconds):
                    began = self.line.at
                    with self.within(seconds), self.assertRaises(EmbeddingError):
                        self.embed()
                    self.assertLessEqual(self.line.at - began, seconds)
        self.assertTrue(waited)

    def test_a_submit_says_whether_something_may_be_left_at_the_vendor(self):
        self.line.hangs = lambda method, path: path.endswith("/files")
        self.assertTrue(self.out_of_time(self.submit, 50.0, cut=True).unsure)
        self.line.hangs = lambda method, path: path.endswith("/batches")
        self.assertTrue(self.out_of_time(self.submit, 50.0, cut=True).unsure)
        self.server.files.clear()
        self.line.hangs = lambda method, path: False
        # The file is there, no batch was asked for, and the file is deleted again.
        self.assertFalse(self.out_of_time(self.submit, LEAST_SECONDS_LONG + 0.5, cut=False).unsure)
        self.assertEqual((self.server.files, self.server.batches), ({}, {}))
        self.assertFalse(self.out_of_time(self.submit, 1.0, cut=False).unsure)


class VoyageTimeLimitTest(HostedTimeLimitCases, unittest.TestCase):
    server_class, vendor_class, batch_class = FakeVoyageBatches, VoyageVendor, VoyageBatch


class OpenAITimeLimitTest(HostedTimeLimitCases, unittest.TestCase):
    server_class, vendor_class, batch_class = FakeOpenAIBatches, OpenAIVendor, OpenAIBatch


if __name__ == "__main__":
    unittest.main()
