"""A run that ended in error reports it as redacted text (UA-500). DBOS hands
back the unpickled exception; an SDK's exception carries the request it sent,
Authorization header included, and FastAPI's encoder would walk it into the
response. And a request-agent run that raises ends as a summary with the error
as data, so DBOS never pickles the exception at all."""
import pickle
import unittest
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch

import httpx
import openai
from fastapi.encoders import jsonable_encoder

import run_events
import runs
from graph import messages
from graph.persisted_errors import PersistedError
from routes import runs as runs_routes
from streaming import key_failure, model_is_gone, user_facing_llm_error
from tests.service_auth_support import guarded_app, signed_client

KEY = "sk-" + "proj-TEST0123456789abcdefghijklmnopqrstuvwxyz"  # joined at run time: no key-shaped literal in the source
TPM = "Rate limit reached for gpt-6-sol on tokens per min (TPM): Limit 50000, Used 45677, Requested 13304."


def _vendor_error() -> Exception:
    request = httpx.Request("POST", "https://api.openai.com/v1/responses", headers={"authorization": f"Bearer {KEY}"})
    return openai.APIError(TPM, request, body={"message": TPM, "code": "rate_limit_exceeded"})


class ErrorTextTest(unittest.TestCase):
    def test_the_sdk_error_would_have_leaked_the_key(self):
        self.assertIn(KEY, str(jsonable_encoder(_vendor_error())))

    def test_the_error_becomes_text_without_the_key(self):
        text = runs_routes._error_text(_vendor_error())
        self.assertEqual(text, f"APIError: {TPM}")

    def test_a_message_quoting_the_key_is_redacted(self):
        text = runs_routes._error_text(RuntimeError(f"Incorrect API key provided: {KEY}"))
        self.assertNotIn(KEY, text)
        self.assertTrue(text.startswith("RuntimeError: Incorrect API key provided: "))

    def test_none_and_strings_pass(self):
        self.assertIsNone(runs_routes._error_text(None))
        self.assertEqual(runs_routes._error_text("already text"), "already text")


class GetRunRouteTest(unittest.TestCase):
    def test_get_run_returns_the_error_as_text(self):
        app = guarded_app(runs_routes.router)
        status = SimpleNamespace(status="ERROR", created_at=1, updated_at=2, error=_vendor_error())
        with patch.object(runs_routes, "_require_ready"), \
                patch.object(runs_routes, "_owner", AsyncMock(return_value="CU1")), \
                patch.object(runs_routes, "_status", AsyncMock(return_value=status)), \
                patch.object(run_events, "latest_seq", AsyncMock(return_value=7)):
            response = signed_client(app).get("/runs/run_x", headers={"X-Customer-Id": "CU1"})
        self.assertEqual(response.status_code, 200)
        self.assertNotIn(KEY, response.text)
        self.assertEqual(response.json()["error"], f"APIError: {TPM}")
        self.assertEqual(response.json()["last_seq"], 7)


class _StatusError(Exception):
    def __init__(self, status: int, text: str):
        super().__init__(text)
        self.status_code = status


class ModelIsGoneTest(unittest.TestCase):
    """`model_gone` makes the proxy go on with another model, so only the vendor's word about this model sets it."""

    def test_each_vendors_answer_about_the_model(self):
        openai_text = "Error code: 404 - {'error': {'message': 'The model `gpt-4` does not exist or you do not have access to it.'}}"
        for model, error in (
            ("gpt-4", _StatusError(404, openai_text)),
            ("gpt-4", PersistedError("NotFoundError", openai_text)),
            ("gpt-4", RuntimeError("The model `gpt-4` has been deprecated, learn more here")),
            ("claude-2", _StatusError(404, "Error code: 404 - {'type': 'error', 'error': {'type': 'not_found_error', 'message': 'model: claude-2'}}")),
            ("gemini-1.0-pro", RuntimeError("404 models/gemini-1.0-pro is not found for API version v1beta")),
            ("llama3-8b-8192", _StatusError(400, "Error code: 400 - {'error': {'message': 'The model `llama3-8b-8192` has been decommissioned "
                                                 "and is no longer supported.', 'code': 'model_decommissioned'}}")),
        ):
            with self.subTest(error=error):
                self.assertTrue(model_is_gone(error, model))

    def test_the_status_counts_where_the_error_has_one(self):
        gone = "The model `gpt-4` does not exist"
        for status in (401, 403, 429, 500, 503):
            with self.subTest(status=status):
                self.assertFalse(model_is_gone(_StatusError(status, gone), "gpt-4"))
                self.assertFalse(model_is_gone(PersistedError("APIError", f"Error code: {status} - {gone}"), "gpt-4"))
        wrapped = RuntimeError(gone)
        wrapped.__cause__ = _StatusError(503, "down")
        self.assertFalse(model_is_gone(wrapped, "gpt-4"))

    def test_something_else_is_missing_or_fails(self):
        for error in (
            _StatusError(404, "File file-1 not found for use with gpt-4"),
            _StatusError(404, "File file-1 not found for use with model gpt-4"),
            _StatusError(400, "gpt-4 has no json_schema (request id req_404a404)"),
            RuntimeError("Rate limit reached for model `gpt-4`, request req_404"),
            RuntimeError("404 collection c_1 not found"),
            RuntimeError("The model `gpt-4.1` does not exist"),
            RuntimeError("The model `gpt-4-turbo` does not exist"),
        ):
            with self.subTest(error=error):
                self.assertFalse(model_is_gone(error, "gpt-4"))
        self.assertFalse(model_is_gone(RuntimeError("404 not found"), None))

    def test_a_decommissioned_model_is_told_as_one_not_found(self):
        kind, shown = user_facing_llm_error(RuntimeError("The model `m` has been decommissioned"), "groq")
        self.assertEqual((kind, shown["code"]), ("model_not_found", "TURN_MODEL_NOT_FOUND"))


class _OurOwn(messages.CodedMessage, RuntimeError):
    status_code = 401


def _quoting(name: str) -> str:
    return f"Error code: 400 - {{'error': {{'message': \"Invalid value for 'tools[0].name': '{name}' is taken\", 'type': 'invalid_request_error', 'code': 'invalid_value'}}}}"


class KeyFailureTest(unittest.TestCase):
    """What it says takes a platform key out of use for a while, so only the vendor's word about the key sets it."""

    def test_the_vendors_word_about_the_key(self):
        for expected, error in (
            ("rejected", _StatusError(401, "no")),
            ("rejected", PersistedError("AuthenticationError", "Error code: 401 - {'error': {'message': 'Incorrect API key provided'}}")),
            ("rejected", RuntimeError("400 API key not valid. Please pass a valid API key.")),
            ("rejected", _StatusError(400, "API key not valid")),
            ("rejected", PersistedError("ChatGoogleGenerativeAIError", "Error calling model 'g' (INVALID_ARGUMENT): 400 INVALID_ARGUMENT. {'error': "
                                        "{'code': 400, 'message': 'API key not valid. Please pass a valid API key.', 'status': 'INVALID_ARGUMENT'}}")),
            ("rejected", PersistedError("BadRequestError", "Error code: 400 - {'error': {'message': 'No.', 'code': 'invalid_api_key'}}")),
            ("rate_limited", PersistedError("APIError", TPM)),
            ("rate_limited", _vendor_error()),
            ("rate_limited", _StatusError(429, "slow down")),
            ("rate_limited", _StatusError(402, "Insufficient Balance")),
            ("rate_limited", RuntimeError("429 RESOURCE_EXHAUSTED. quota")),
        ):
            with self.subTest(error=error):
                self.assertEqual(key_failure(error), expected)

    def test_everything_else_says_nothing_about_it(self):
        for error in (
            _StatusError(403, "invalid api key for this model"),
            PersistedError("PermissionDeniedError", "Error code: 403 - invalid api key scope"),
            RuntimeError("403 PERMISSION_DENIED: invalid api key"),
            RuntimeError('FATAL: password authentication failed for user "engine"'),
            RuntimeError("401 documents were read"),
            _StatusError(500, "rate limit service down"),
            _OurOwn("ENGINE_GRAPH_FAILED"),
            *(made(name) for name in ("invalid_api_key", "rate_limit", "rate_limit_exceeded", "Invalid API key") for made in (
                lambda name: _StatusError(400, _quoting(name)),
                lambda name: PersistedError("BadRequestError", _quoting(name)),
                lambda name: RuntimeError(f"tool {name} failed: too many requests"),
                lambda name: openai.BadRequestError(_quoting(name), response=httpx.Response(400, request=httpx.Request("POST", "https://api.openai.com")),
                                                    body={"message": f"'{name}' is taken", "code": "invalid_value"}),
            )),
        ):
            with self.subTest(error=error):
                self.assertIsNone(key_failure(error))


class _FailingGraph:
    async def ainvoke(self, state, config=None):
        raise _vendor_error()


class RequestAgentRunTest(unittest.IsolatedAsyncioTestCase):
    async def test_a_raising_graph_ends_as_an_error_summary(self):
        run_input = {
            "customer_id": "c", "graph_id": "g", "llm_provider": "openai", "llm_model": "gpt-6-sol",
            "variables": {}, "request_source": "conversation_title",
        }
        with patch.object(runs.durable_runtime, "get_checkpointer", return_value=object()), \
                patch.object(runs, "get_graph_and_nodes_by_id", return_value=({"id": "g"}, [])), \
                patch.object(runs, "get_or_build_durable_graph", return_value=(_FailingGraph(), 10)), \
                patch.object(runs, "_prepare_agent_node_configs", return_value=({}, None)), \
                patch.object(runs, "_build_agent_graph_state", return_value={}):
            summary = await runs._request_agent_run("ra-1", run_input)
        self.assertEqual((summary["error_type"], summary["code"]), ("rate_limit", "TURN_RATE_LIMIT"))
        self.assertIsNone(summary["generated_response"])
        self.assertIs(summary["model_gone"], False)
        self.assertNotIn(KEY, repr(summary))
        self.assertNotIn(KEY.encode(), pickle.dumps(summary))


if __name__ == "__main__":
    unittest.main()
