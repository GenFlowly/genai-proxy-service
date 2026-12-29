"""utils.retry logs an error's class and a code or status (observability.describe_error), never its message."""
import asyncio
import unittest
from unittest import mock

from encoding_library.utils import retry

SECRET = "Incorrect API key provided: sk-live-1234 for input 'the patient has diabetes'"


class Refused(Exception):
    def __init__(self, **attributes):
        super().__init__(SECRET)
        for name, value in attributes.items():
            setattr(self, name, value)


class RetryLogsTest(unittest.TestCase):
    def logged(self, error: Exception, call=None) -> list[str]:
        def fail():
            raise error

        with mock.patch.object(retry.time, "sleep"), self.assertLogs(retry.logger, level="DEBUG") as logs:
            with self.assertRaises(type(error)):
                (call or (lambda: retry.retry_call(fail, operation="milvus.search", max_attempts=2)))()
        lines = [record.getMessage() for record in logs.records]
        self.assertTrue(all(record.exc_info is None for record in logs.records))
        for line in lines:
            for private in ("sk-live", "patient", "diabetes", "Incorrect"):
                self.assertNotIn(private, line)
        return lines

    def test_each_retry_and_the_last_failure_name_the_class_and_the_code(self):
        first, last = self.logged(Refused(status_code=503))
        self.assertRegex(first, r"^Retry 1/1 for milvus\.search in \d\.\d\ds after: Refused \(status 503\)$")
        self.assertEqual(last, "All 2 attempts failed for milvus.search: Refused (status 503)")

    def test_an_async_call_logs_the_same(self):
        @retry.retry("tavily", max_attempts=2, base_delay=0.0)
        async def fail():
            raise Refused(code=7)

        lines = self.logged(Refused(), lambda: asyncio.run(fail()))
        self.assertEqual([line.rsplit("Refused ", 1)[1] for line in lines], ["(code 7)", "(code 7)"])

    def test_a_proxied_client_logs_the_same(self):
        class Client:
            def search(self):
                raise Refused(code=1100)

        proxy = retry.RetryingProxy(Client(), operation="milvus", max_attempts=2)
        self.assertEqual(self.logged(Refused(), proxy.search)[-1],
                         "All 2 attempts failed for milvus.search: Refused (code 1100)")

    def test_only_a_number_or_one_word_is_a_code(self):
        response = mock.Mock(spec=["status_code"], status_code=429)
        for attributes, told in (({}, ""), ({"code": "rate_limited"}, " (code rate_limited)"), ({"code": 65535}, " (code 65535)"),
                                 ({"response": response}, " (status 429)"), ({"code": SECRET}, ""), ({"code": "The patient"}, ""),
                                 ({"code": True}, ""), ({"code": None}, ""), ({"code": lambda: SECRET}, ""), ({"code": "a" * 65}, ""),
                                 ({"code": "rate_limited\n"}, "")):
            with self.subTest(attributes=attributes):
                self.assertTrue(self.logged(Refused(**attributes))[-1].endswith(f": Refused{told}"))


if __name__ == "__main__":
    unittest.main()
