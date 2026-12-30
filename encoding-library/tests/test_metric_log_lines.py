"""What a Lambda prints for a metric: a plain log line that CloudWatch makes no paid metric of."""
import contextlib
import io
import json
import os
import unittest
from unittest import mock

from encoding_library.observability import metrics, track


class MetricLogLinesTest(unittest.TestCase):
    def setUp(self):
        for name, value in (("_emitter", None), ("_service", "unknown"), ("_label_values_seen", {})):
            patch = mock.patch.object(metrics, name, value)
            patch.start()
            self.addCleanup(patch.stop)
        environ = mock.patch.dict(os.environ, {"AWS_LAMBDA_FUNCTION_NAME": "a-lambda"})
        environ.start()
        self.addCleanup(environ.stop)
        os.environ.pop("OBS_METRICS_BACKEND", None)

    def printed(self, emit) -> list[str]:
        with contextlib.redirect_stdout(io.StringIO()) as out:
            emit()
        return out.getvalue().splitlines()

    def test_a_lambda_prints_one_plain_json_line_for_each_sample(self):
        def emit():
            metrics.configure_observability("encoding-server")
            metrics.count("index_events_total", operation="upsert", result="done", customer_id="CU1")
            metrics.observe("rag_embed_latency_seconds", 0.25, vendor="openai")

        lines = self.printed(emit)
        self.assertEqual([json.loads(line) for line in lines], [
            {"metric": "index_events_total", "value": 1, "operation": "upsert", "result": "done", "service": "encoding-server"},
            {"metric": "rag_embed_latency_seconds", "value": 0.25, "vendor": "openai", "service": "encoding-server"}])

    def test_no_line_has_the_envelope_that_cloudwatch_makes_paid_metrics_of(self):
        def emit():
            metrics.count("a_total")
            metrics.observe("a_duration_seconds", 1.5, status="ok")
            metrics.gauge("a_gauge", lambda: 1.0)
            track("b")(lambda: None)()

        lines = self.printed(emit)
        self.assertEqual(len(lines), 4)
        for line in lines:
            self.assertNotIn("_aws", line)
            self.assertNotIn("CloudWatchMetrics", line)

    def test_no_label_can_take_the_place_of_the_name_or_the_value(self):
        self.assertFalse({"metric", "value", "_aws"} & metrics.ALLOWED_DIMENSIONS)


if __name__ == "__main__":
    unittest.main()
