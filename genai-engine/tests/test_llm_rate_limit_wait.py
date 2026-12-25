"""A rate-limited durable LLM call waits as long as the vendor asks before its
next attempt, up to LLM_STEP_RATE_LIMIT_MAX_WAIT_SEC (15 s), within the same
three attempts. A longer ask fails the call at once. Each vendor's real
exception type is built the way its SDK raises it; no network is reached.
"""
import os
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import AsyncMock, patch

import anthropic
import httpx
import openai

import graph.nodes.llm_node as llm_node_module
from graph.nodes.llm_node import _is_transient_llm_error, _vendor_wait_seconds
from streaming import user_facing_llm_error

KEY = "sk-" + "proj-TEST0123456789abcdefghijklmnopqrstuvwxyz"  # joined at run time: no key-shaped literal in the source


def _tpm(wait: str) -> str:
    return ("Rate limit reached for gpt-6-sol on tokens per min (TPM): Limit 50000, Used 45677, "
            f"Requested 13304. Please try again in {wait}. Visit https://platform.openai.com/account/rate-limits.")


def _openai_stream_error(wait: str = "10.777s") -> Exception:
    # How prod saw it (incident 2026-12-23): the Responses stream's error event, no headers.
    request = httpx.Request("POST", "https://api.openai.com/v1/responses", headers={"authorization": f"Bearer {KEY}"})
    return openai.APIError(_tpm(wait), request, body={"message": _tpm(wait), "code": "rate_limit_exceeded"})


def _http_429(cls, url: str, headers: dict, message: str = "rate limit") -> Exception:
    request = httpx.Request("POST", url, headers={"authorization": f"Bearer {KEY}"})
    body = {"error": {"type": "rate_limit_error", "message": message}}
    response = httpx.Response(429, json=body, request=request, headers=headers)
    return cls(f"Error code: 429 - {body}", response=response, body=body)


class _Failing:
    def __init__(self, error):
        self.error = error

    async def ainvoke(self, messages):
        raise self.error


class VendorWaitTest(unittest.TestCase):
    def test_the_message_of_a_stream_error(self):
        self.assertAlmostEqual(_vendor_wait_seconds(_openai_stream_error()), 10.777)
        self.assertAlmostEqual(_vendor_wait_seconds(_openai_stream_error("1m30s")), 90.0)
        self.assertAlmostEqual(_vendor_wait_seconds(_openai_stream_error("820ms")), 0.82)

    def test_the_headers_of_an_http_429(self):
        url = "https://api.openai.com/v1/chat/completions"
        self.assertAlmostEqual(_vendor_wait_seconds(
            _http_429(openai.RateLimitError, url, {"retry-after-ms": "4200", "retry-after": "5"})), 4.2)
        self.assertAlmostEqual(_vendor_wait_seconds(
            _http_429(anthropic.RateLimitError, "https://api.anthropic.com/v1/messages", {"retry-after": "7"})), 7.0)

    def test_gemini_says_retry_in_or_gives_a_retry_delay(self):
        self.assertAlmostEqual(_vendor_wait_seconds(RuntimeError(
            "429 RESOURCE_EXHAUSTED. You exceeded your current quota. Please retry in 10.452137891s.")), 10.452137891)
        self.assertAlmostEqual(_vendor_wait_seconds(RuntimeError(
            "429 RESOURCE_EXHAUSTED. {'details': [{'@type': 'type.googleapis.com/google.rpc.RetryInfo', "
            "'retryDelay': '12s'}]}")), 12.0)

    def test_no_ask_is_none(self):
        self.assertIsNone(_vendor_wait_seconds(RuntimeError("Rate limit reached. Please try again later.")))
        self.assertIsNone(_vendor_wait_seconds(
            _http_429(anthropic.RateLimitError, "https://api.anthropic.com/v1/messages", {})))


class StepWaitTest(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.slept = AsyncMock()
        self.counted = []
        for patcher in (
            patch.object(llm_node_module, "platform_key_credentials", return_value={}),
            patch.object(llm_node_module, "resolve_credentials", return_value={"openai_api_key": KEY}),
            patch.object(llm_node_module.asyncio, "sleep", self.slept),
            patch.object(llm_node_module, "count", side_effect=lambda name, **labels: self.counted.append(labels)),
            patch.object(llm_node_module, "observe"),
        ):
            patcher.start()
            self.addCleanup(patcher.stop)

    async def fail_step(self, error, attempt=(0, 3)):
        with patch.object(llm_node_module, "_build_llm_and_structured", return_value=(_Failing(error), None)), \
                patch.object(llm_node_module, "_step_attempt", return_value=attempt):
            with self.assertRaises(type(error)) as raised:
                await llm_node_module._llm_invoke_step("openai", "c", "gpt-6-sol", 100, [], False, [], None, None, [])
        return raised.exception

    async def test_the_first_retry_waits_what_the_vendor_asked_less_the_backoff_to_come(self):
        error = await self.fail_step(_openai_stream_error())
        self.slept.assert_awaited_once()
        self.assertAlmostEqual(self.slept.await_args.args[0], 10.777 - 1.0)
        self.assertTrue(_is_transient_llm_error(error))
        self.assertEqual(self.counted, [{"outcome": "waited", "vendor": "openai"}])

    async def test_the_second_retry_counts_the_longer_backoff(self):
        await self.fail_step(_openai_stream_error(), attempt=(1, 3))
        self.assertAlmostEqual(self.slept.await_args.args[0], 10.777 - 2.0)

    async def test_the_last_attempt_waits_for_nothing(self):
        error = await self.fail_step(_openai_stream_error(), attempt=(2, 3))
        self.slept.assert_not_awaited()
        self.assertEqual(self.counted, [])
        self.assertTrue(_is_transient_llm_error(error))

    async def test_an_ask_over_the_cap_fails_the_call_now_with_the_vendors_words(self):
        error = await self.fail_step(_openai_stream_error("1m0s"))
        self.slept.assert_not_awaited()
        self.assertFalse(_is_transient_llm_error(error))
        self.assertEqual(self.counted, [{"outcome": "over_cap", "vendor": "openai"}])
        kind, payload = user_facing_llm_error(error, "openai")
        self.assertEqual((kind, payload["code"]), ("rate_limit", "TURN_RATE_LIMIT"))
        self.assertIn("Please try again in 1m0s.", payload["detail"])

    async def test_a_short_ask_is_covered_by_the_backoff(self):
        await self.fail_step(_openai_stream_error("400ms"))
        self.slept.assert_not_awaited()

    async def test_a_rate_limit_that_asks_nothing_keeps_the_backoff(self):
        await self.fail_step(openai.APIError("Rate limit reached for gpt-6-sol.", httpx.Request("POST", "https://x"),
                                             body=None))
        self.slept.assert_not_awaited()

    async def test_an_error_that_is_not_a_rate_limit_never_waits(self):
        url = "https://api.openai.com/v1/chat/completions"
        refused = _http_429(openai.AuthenticationError, url, {"retry-after": "5"}, message="Incorrect API key provided")
        await self.fail_step(refused)
        self.slept.assert_not_awaited()

    async def test_outside_a_durable_step_nothing_waits(self):
        await self.fail_step(_openai_stream_error(), attempt=None)
        self.slept.assert_not_awaited()

    async def test_the_key_still_never_leaves_with_the_error(self):
        error = await self.fail_step(_http_429(openai.RateLimitError, "https://api.openai.com/v1/chat/completions",
                                               {"retry-after": "3"}))
        self.assertIsNone(error.response)
        self.assertNotIn(KEY, repr(error.__dict__))


class RealDbosRetryTest(unittest.TestCase):
    """The step under DBOS's own retry loop (DBOS over SQLite, in a child
    process like tests/durable_child.py): a stream error asking for 0.6 s is
    retried after 0.6 s, not after DBOS's 0.05 s backoff, and the second
    attempt's answer is the step's result."""

    def test_dbos_retries_after_the_vendors_wait(self):
        with tempfile.TemporaryDirectory() as tmp:
            env = {**os.environ, "LLM_STEP_INTERVAL_SEC": "0.05", "DBOS_INTERNAL_QUEUE_POLL_SEC": "0.2"}
            child = os.path.join(os.path.dirname(__file__), "rate_limit_child.py")
            out = subprocess.run([sys.executable, child, os.path.join(tmp, "dbos.sqlite")], env=env,
                                 capture_output=True, text=True, timeout=120)
        self.assertEqual(out.returncode, 0, out.stderr[-3000:])
        attempts, gap, answer = out.stdout.strip().splitlines()[-1].split()
        self.assertEqual((attempts, answer), ("2", "ok"))
        self.assertGreaterEqual(float(gap), 0.55)
        self.assertLess(float(gap), 3.0)


if __name__ == "__main__":
    unittest.main()
