"""A durable LLM step that fails never hands DBOS the API key.

DBOS pickles a failed step's exception into operation_outputs.error. A vendor
SDK's exception holds the HTTP request it sent, whose headers carry the key,
so the step drops it first. Each vendor's real exception type is built the way
its SDK raises it; no network is reached.
"""
import pickle
import unittest
from unittest.mock import patch

import anthropic
import httpx
import openai
from dbos._error import DBOSMaxStepRetriesExceeded
from google.genai import errors as genai_errors
from langchain_openai.chat_models.base import OpenAIRateLimitError

import graph.nodes.llm_node as llm_node_module
from graph.image_normalize import UnsupportedImageError
from graph.nodes.llm_node import _is_transient_llm_error
from streaming import user_facing_llm_error

KEY = "sk-proj-TEST-0123456789abcdefghijklmnopqrstuvwxyz"
TPM = ("Rate limit reached for gpt-6-sol in project proj_r5xN6CYsCQlVbUUvvw6onf3a organization "
       "org-JG2Qoik3eDdHpygP6XwktKJL on tokens per min (TPM): Limit 50000, Used 45677, Requested 13304. "
       "Please try again in 10.777s. Visit https://platform.openai.com/account/rate-limits to learn more.")


def _request(url: str, **headers) -> httpx.Request:
    return httpx.Request("POST", url, headers=headers)


def _response(request: httpx.Request, status: int, body: dict) -> httpx.Response:
    return httpx.Response(status, json=body, request=request, headers={"retry-after": "11"})


def _openai_stream_error() -> Exception:
    # How prod saw it: the Responses stream's error event, raised mid-stream.
    request = _request("https://api.openai.com/v1/responses", authorization=f"Bearer {KEY}")
    return openai.APIError(TPM, request, body={"message": TPM, "type": "tokens", "code": "rate_limit_exceeded"})


def _openai_429() -> Exception:
    request = _request("https://api.openai.com/v1/chat/completions", authorization=f"Bearer {KEY}")
    body = {"error": {"message": TPM, "type": "tokens", "code": "rate_limit_exceeded"}}
    return OpenAIRateLimitError(f"Error code: 429 - {body}", response=_response(request, 429, body), body=body)


def _anthropic_429() -> Exception:
    request = _request("https://api.anthropic.com/v1/messages", **{"x-api-key": KEY})
    body = {"type": "error", "error": {"type": "rate_limit_error", "message": "rate limit"}}
    return anthropic.RateLimitError(f"Error code: 429 - {body}", response=_response(request, 429, body), body=body)


def _gemini_429() -> Exception:
    request = _request("https://generativelanguage.googleapis.com/v1beta/models/x:generateContent",
                       **{"x-goog-api-key": KEY})
    body = {"error": {"code": 429, "message": "Resource has been exhausted", "status": "RESOURCE_EXHAUSTED"}}
    return genai_errors.ClientError(429, body, _response(request, 429, body))


def _httpx_status_error() -> Exception:
    request = _request("https://api.mistral.ai/v1/chat/completions", authorization=f"Bearer {KEY}")
    return httpx.HTTPStatusError("Client error '429 Too Many Requests'", request=request,
                                 response=_response(request, 429, {}))


VENDOR_ERRORS = {
    "openai stream error": _openai_stream_error,
    "openai 429": _openai_429,
    "anthropic 429": _anthropic_429,
    "gemini 429": _gemini_429,
    "httpx status error": _httpx_status_error,
}


class _Failing:
    def __init__(self, error):
        self.error = error

    async def ainvoke(self, messages):
        raise self.error


class DurableStepSecretTest(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        for patcher in (
            patch.object(llm_node_module, "platform_key_credentials", return_value={}),
            patch.object(llm_node_module, "resolve_credentials", return_value={"openai_api_key": KEY}),
        ):
            patcher.start()
            self.addCleanup(patcher.stop)

    async def fail_step(self, error):
        with patch.object(llm_node_module, "_build_llm_and_structured", return_value=(_Failing(error), None)):
            with self.assertRaises(type(error)) as raised:
                await llm_node_module._llm_invoke_step("openai", "c", "gpt-6-sol", 100, [], False, [], None, None, [])
        return raised.exception

    async def test_what_dbos_persists_never_holds_the_key(self):
        for name, make in VENDOR_ERRORS.items():
            with self.subTest(name):
                self.assertIn(KEY.encode(), pickle.dumps(make()), "the SDK error should carry the key")
                error = await self.fail_step(make())
                self.assertNotIn(KEY.encode(), pickle.dumps(error))
                self.assertNotIn(KEY.encode(), pickle.dumps(DBOSMaxStepRetriesExceeded("llm_invoke", 3, [error])))

    async def test_the_error_reads_and_classifies_as_before(self):
        for name, make in VENDOR_ERRORS.items():
            with self.subTest(name):
                original, error = make(), await self.fail_step(make())
                self.assertIs(type(error), type(original))
                self.assertEqual(str(error), str(original))
                self.assertEqual(_is_transient_llm_error(error), _is_transient_llm_error(original))
                self.assertEqual(user_facing_llm_error(error, "openai"), user_facing_llm_error(original, "openai"))

    async def test_the_prod_rate_limit_still_reaches_the_person_as_one(self):
        error = await self.fail_step(_openai_stream_error())
        kind, payload = user_facing_llm_error(DBOSMaxStepRetriesExceeded("llm_invoke", 3, [error]), "openai")
        self.assertEqual((kind, payload["code"]), ("rate_limit", "TURN_RATE_LIMIT"))
        self.assertIn("Please try again in 10.777s.", payload["detail"])
        self.assertEqual(error.body["code"], "rate_limit_exceeded")

    async def test_a_pooled_key_is_judged_on_the_whole_error(self):
        seen = []
        with patch.object(llm_node_module, "_pooled_call_failed",
                          side_effect=lambda credentials, e: seen.append(e.response.headers["retry-after"])):
            await self.fail_step(_openai_429())
        self.assertEqual(seen, ["11"])

    async def test_our_own_errors_pass_through_unchanged(self):
        error = await self.fail_step(UnsupportedImageError("ATTACHMENT_EMPTY_DECLARED", mediaType="image/png"))
        self.assertEqual((error.code, error.params), ("ATTACHMENT_EMPTY_DECLARED", {"mediaType": "image/png"}))


if __name__ == "__main__":
    unittest.main()
