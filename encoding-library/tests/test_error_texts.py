"""What a log line says of an exception: its class and code, never its text, which quotes what a
database or a vendor was sent."""
import asyncio
import json
import logging
import sys
import unittest
import uuid
from unittest import mock

from encoding_library.observability import ErrorWithoutText, JsonFormatter, describe_error
from encoding_library.utils import model_registry, retry as retrying, voyage_batch

SECRET = "zebra"


class Refused(Exception):
    def __init__(self, **told):
        super().__init__(f'cannot parse expression: note_value like "%{SECRET}%"')
        self.__dict__.update(told)


class Answer:
    status_code = 429


class DescribeErrorTest(unittest.TestCase):
    def test_a_class_and_a_code_or_a_status_and_nothing_else(self):
        for told, described in (({}, "Refused"), ({"code": 1100}, "Refused (code 1100)"), ({"code": "invalid_api_key"}, "Refused (code invalid_api_key)"),
                                ({"code": None, "status_code": 503}, "Refused (status 503)"), ({"response": Answer()}, "Refused (status 429)"),
                                ({"response": {"Error": {"Code": "ThrottlingException", "Message": SECRET}}}, "Refused (code ThrottlingException)"),
                                ({"response": {"Error": SECRET}}, "Refused"), ({"code": f"no {SECRET}"}, "Refused"), ({"code": SECRET * 20}, "Refused"),
                                ({"code": True}, "Refused"), ({"code": lambda: 1}, "Refused")):
            with self.subTest(told=told):
                self.assertEqual(describe_error(Refused(**told)), described)

    def test_a_code_that_looks_like_a_key_or_an_id_is_not_told(self):
        key = "".join(("sk", "-", "proj", "-", "a1B2" * 5))
        for code in (key, key.replace("-", "_"), "a1B2" * 8, "QwErTyUiOpAsDfGh", uuid.uuid4().hex, str(uuid.uuid4()), "CU-20418", "conv_7f3a", "20260101120000", 20260101120000):
            with self.subTest(code=code):
                self.assertEqual(describe_error(Refused(code=code)), "Refused")


class FormatterTest(unittest.TestCase):
    def entry(self, msg, *args, **more) -> dict:
        line = JsonFormatter("test").format(logging.LogRecord("t", logging.ERROR, __file__, 1, msg, args, more.pop("exc_info", None)))
        self.assertNotIn(SECRET, line)
        return json.loads(line)

    def test_an_exception_is_told_without_its_text_wherever_it_stands(self):
        error = Refused(code=1100)
        self.assertEqual(self.entry("search %s failed: %s", "x", error)["message"], "search x failed: Refused (code 1100)")
        self.assertEqual(self.entry("%(who)s: %(e)s", {"who": "x", "e": error})["message"], "x: Refused (code 1100)")
        self.assertEqual(self.entry(error)["message"], "Refused (code 1100)")

    def test_a_traceback_keeps_its_frames_and_loses_the_text_of_the_cause_too(self):
        try:
            try:
                raise Refused()
            except Refused as e:
                raise ValueError(f"about {SECRET}") from e
        except ValueError:
            told = self.entry("failed", exc_info=sys.exc_info())["exc_info"]
        self.assertTrue(told.startswith("Traceback (most recent call last):"))
        self.assertIn("test_a_traceback_keeps_its_frames", told)
        self.assertTrue(told.endswith("\nValueError"), told)


class StandInTest(unittest.TestCase):
    def test_a_stand_in_is_told_as_the_exception_it_stands_for(self):
        for error, told in ((ValueError("zebra"), "ValueError"), (Refused(code=1100), "Refused (code 1100)")):
            stand_in = ErrorWithoutText(describe_error(error))
            with self.subTest(told=told):
                self.assertEqual(describe_error(stand_in), told)
                record = logging.LogRecord("x", logging.ERROR, "f", 1, "failed: %s", (stand_in,), (ErrorWithoutText, stand_in, None))
                line = json.loads(JsonFormatter("test").format(record))
                self.assertEqual((line["message"], line["exc_info"]), (f"failed: {told}", f"Traceback (most recent call last):\n{told}"))


class LibraryLinesTest(unittest.TestCase):
    def test_a_retried_call_and_one_that_gave_up_are_logged_without_the_text(self):
        error = Refused(code=1100)

        def fails():
            raise error

        async def fails_too():
            raise error

        calls = {"call": lambda: retrying.retry_call(fails, operation="milvus", base_delay=0),
                 "proxy": lambda: retrying.RetryingProxy(mock.Mock(query=fails), operation="milvus", base_delay=0).query(),
                 "decorator": retrying.retry("milvus", base_delay=0)(fails),
                 "coroutine": lambda: asyncio.run(retrying.retry("milvus", base_delay=0)(fails_too)())}
        for name, call in calls.items():
            with self.subTest(name), self.assertLogs(retrying.logger) as logs, self.assertRaises(Refused):
                call()
            self.assertEqual([record.levelname for record in logs.records], ["WARNING", "WARNING", "ERROR"])
            for line in logs.output:
                self.assertIn("Refused (code 1100)", line)
                self.assertNotIn(SECRET, line)

    def test_a_batch_result_that_failed_or_cannot_be_read_is_logged_without_what_it_holds(self):
        lines = [f"not json {SECRET}", json.dumps({"custom_id": "b0c0", "error": {"message": SECRET}, "response": {"status_code": 400}})]
        with self.assertLogs(voyage_batch.logger) as logs:
            voyage_batch.parse_batch_results("\n".join(lines))
        self.assertEqual(len(logs.output), 2)
        self.assertIn("b0c0 failed (status 400)", logs.output[1])
        self.assertNotIn(SECRET, "".join(logs.output))

    def test_a_registry_that_cannot_be_read_is_logged_without_the_text(self):
        with mock.patch("boto3.client", side_effect=Refused()), mock.patch.dict(model_registry._chunking_params_cache, clear=True), \
                self.assertLogs(model_registry.logger) as logs:
            model_registry.get_chunking_params("voyage", "voyage-4-large")
        self.assertIn("Refused", logs.output[0])
        self.assertNotIn(SECRET, logs.output[0])


if __name__ == "__main__":
    unittest.main()
