import unittest

from encoding_library.core import metrics


class MetricsTest(unittest.TestCase):
    def setUp(self):
        self.sink = metrics.MemorySink()
        metrics.set_sink(self.sink, host="engine", strict=True)
        self.addCleanup(metrics.set_sink, metrics.NullSink())

    def test_every_sample_carries_the_host(self):
        metrics.count(metrics.CHUNKS_WRITTEN, 3, store="postgres", kind="conversation")
        self.assertEqual(self.sink.total(metrics.CHUNKS_WRITTEN, host="engine", store="postgres"), 3)

    def test_an_unknown_label_fails_in_strict_mode(self):
        for label in ("customer_id", "query", "key", "partition", "text"):
            with self.subTest(label=label), self.assertRaises(metrics.UnknownLabel):
                metrics.count(metrics.SEARCH_REQUESTS, **{label: "x"})

    def test_an_unknown_label_is_dropped_otherwise(self):
        metrics.set_sink(self.sink, host="mac")
        metrics.count(metrics.SEARCH_REQUESTS, customer_id="CU1", policy="search")
        (key,) = [k for k in self.sink.counts if k[0] == metrics.SEARCH_REQUESTS]
        self.assertEqual(dict(key[1]), {"host": "mac", "policy": "search"})

    def test_adapter_call_counts_calls_and_failures_by_exception_class(self):
        with metrics.adapter_call("sqlite_text", "search"):
            pass
        with self.assertRaises(KeyError):
            with metrics.adapter_call("sqlite_text", "search"):
                raise KeyError("x")
        self.assertEqual(self.sink.total(metrics.ADAPTER_CALLS, adapter="sqlite_text", operation="search"), 1)
        self.assertEqual(self.sink.total(metrics.ADAPTER_ERRORS, adapter="sqlite_text", code="KeyError"), 1)

    def test_timed_observes_seconds(self):
        with metrics.timed(metrics.SEARCH_LATENCY, leg="keyword"):
            pass
        (values,) = self.sink.observations.values()
        self.assertEqual(len(values), 1)
        self.assertGreaterEqual(values[0], 0.0)

    def test_a_failing_sink_never_breaks_the_caller(self):
        class Broken:
            def count(self, *a):
                raise RuntimeError("down")

            def observe(self, *a):
                raise RuntimeError("down")

        metrics.set_sink(Broken())
        metrics.count(metrics.EMBED_REQUESTS, vendor="voyage")
        metrics.observe(metrics.EMBED_LATENCY, 0.1, vendor="voyage")

    def test_the_names_are_the_rag_set(self):
        self.assertTrue(all(n.startswith("rag_") for n in metrics.NAMES))
        self.assertIn("rag_search_requests_total", metrics.NAMES)

    def test_the_observability_sink_accepts_every_allowed_label(self):
        from encoding_library.observability import ALLOWED_DIMENSIONS

        self.assertEqual(metrics.ALLOWED_LABELS - set(ALLOWED_DIMENSIONS), set())


if __name__ == "__main__":
    unittest.main()
