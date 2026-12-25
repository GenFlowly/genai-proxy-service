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
from routes import runs as runs_routes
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
        self.assertNotIn(KEY, repr(summary))
        self.assertNotIn(KEY.encode(), pickle.dumps(summary))


if __name__ == "__main__":
    unittest.main()
