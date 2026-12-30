"""The search counters of the Mac: the cloud's metric set, as numbers alone (UA-789)."""
import threading
import unittest

from encoding_library.core import metrics
from hosts.mac import counters
from hosts.mac.tests.harness import IDENTITY, Sidecar, cleanup, short_dir


class CountersTest(unittest.TestCase):
    def setUp(self):
        self.sink = counters.Counters()
        self.addCleanup(metrics.set_sink, metrics.NullSink())
        metrics.set_sink(self.sink, host=counters.HOST)

    def test_counts_add_up_and_an_observation_is_kept_as_count_and_sum(self):
        metrics.count(metrics.CHUNKS_WRITTEN, 3, store="text", kind="memory")
        metrics.count(metrics.CHUNKS_WRITTEN, 2, store="text", kind="memory")
        metrics.observe(metrics.SEARCH_LATENCY, 0.25, leg="total")
        metrics.observe(metrics.SEARCH_LATENCY, 0.5, leg="total")
        self.assertEqual(self.sink.read(), [
            {"name": "rag_chunks_written_total", "labels": {"host": "mac", "kind": "memory", "store": "text"}, "value": 5},
            {"name": "rag_search_latency_seconds_count", "labels": {"host": "mac", "leg": "total"}, "value": 2},
            {"name": "rag_search_latency_seconds_sum", "labels": {"host": "mac", "leg": "total"}, "value": 0.75}])

    def test_a_label_that_could_name_someone_is_left_out(self):
        metrics.count(metrics.SEARCH_REQUESTS, customer_id="auth0|1", query="zebra", mode="hybrid")
        self.assertEqual(self.sink.read()[0]["labels"], {"host": "mac", "mode": "hybrid"})

    def test_threads_lose_no_count(self):
        def add():
            for _ in range(2_000):
                metrics.count(metrics.ADAPTER_CALLS, adapter="sqlite")

        threads = [threading.Thread(target=add) for _ in range(8)]
        for t in threads:
            t.start()
        for t in threads:
            t.join()
        self.assertEqual(self.sink.read()[0]["value"], 16_000)

    def test_the_series_are_bounded_and_the_known_ones_go_on(self):
        for i in range(counters.MAX_SERIES + 5):
            metrics.count(metrics.ADAPTER_ERRORS, code=str(i))
        metrics.count(metrics.ADAPTER_ERRORS, code="0")
        self.assertEqual(len(self.sink.read()), counters.MAX_SERIES)
        self.assertIn({"name": metrics.ADAPTER_ERRORS, "labels": {"code": "0", "host": "mac"}, "value": 2}, self.sink.read())


class StatusTest(unittest.TestCase):
    def test_the_engine_answers_the_counters_of_its_searches_without_what_was_asked(self):
        base = short_dir("ct")
        self.addCleanup(cleanup, base)
        sidecar = Sidecar(base)
        self.addCleanup(sidecar.stop)
        sidecar.start()
        with sidecar.client() as c:
            self.assertEqual(c.get("/api/v1/search?q=quittenmus", headers={"X-Identity": IDENTITY}).status_code, 200)
            answer = c.get("/engine/search/status")
        found = answer.json()["counters"]
        self.assertGreaterEqual(sum(row["value"] for row in found if row["name"] == metrics.SEARCH_REQUESTS), 1)
        self.assertEqual({row["labels"]["host"] for row in found}, {"mac"})
        self.assertTrue(all(row["name"].startswith("rag_") for row in found))
        self.assertNotIn("quittenmus", answer.text)


if __name__ == "__main__":
    unittest.main()
