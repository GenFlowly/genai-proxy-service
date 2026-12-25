"""Every route that runs on a vendor key refuses a body that carries one
(UA-509): 400 BODY_KEY_NOT_ACCEPTED, counted, before any key is resolved or
any vendor called. /validate-key and /execute-agent-graph are covered with
their own route tests. No AWS or vendor is reached."""
import json
import unittest
from unittest.mock import patch

from fastapi.testclient import TestClient

import graph.credentials as credentials
import routes.call_control as call_control_module
import routes.model_metadata as model_metadata_module
import routes.models as models_module
import routes.probe_models as probe_models_module
import routes.realtime_secret as realtime_secret_module
import routes.retrieve as retrieve_module
import voice.session as session_module
from tests.service_auth_support import guarded_app, signed_client

KEY = "sk-" + "proj-TEST0123456789abcdefghijklmnopqrstuvwxyz"  # joined at run time: no key-shaped literal in the source
REFUSED = {"detail": {"code": "BODY_KEY_NOT_ACCEPTED"}}


def _client(*modules) -> TestClient:
    return signed_client(guarded_app(*(module.router for module in modules)))


class RoutesRefuseABodyKeyTest(unittest.TestCase):
    def setUp(self):
        self.counted = patch.object(credentials, "count").start()
        self.addCleanup(patch.stopall)

    def refused_by(self, source):
        self.assertEqual([(c.args[0], c.kwargs["source"]) for c in self.counted.call_args_list],
                         [("body_key_refused_total", source)])

    def test_retrieve(self):
        with patch.object(retrieve_module, "get_or_build_graph") as build:
            response = _client(retrieve_module).post("/retrieve", json={
                "customer_id": "c", "client": "t", "data_type": "text", "raw_data": {"query_data": "hi"},
                "llm_credentials": {"openai_api_key": KEY},
            })
        self.assertEqual((response.status_code, response.json()), (400, REFUSED))
        build.assert_not_called()
        self.refused_by("retrieve")

    def test_voice_call_attach(self):
        with patch.object(call_control_module, "resolve_api_key") as resolve:
            response = _client(call_control_module).post(
                "/voice/calls/attach", json={"call_id": "x", "customer_id": "c", "api_key": KEY}
            )
        self.assertEqual((response.status_code, response.json()), (400, REFUSED))
        resolve.assert_not_called()
        self.refused_by("voice_call")

    def test_voice_client_secret(self):
        with patch.object(realtime_secret_module, "resolve_api_key") as resolve:
            response = _client(realtime_secret_module).post(
                "/voice/client-secret", json={"customer_id": "c", "model": "m", "instructions": "i", "api_key": KEY}
            )
        self.assertEqual((response.status_code, response.json()), (400, REFUSED))
        resolve.assert_not_called()
        self.refused_by("voice_secret")

    def test_model_metadata_refuses_the_whole_request_for_one_vendor(self):
        with patch.object(model_metadata_module, "resolve_api_key") as resolve:
            response = _client(model_metadata_module).post("/models/metadata", json={"vendors": [
                {"provider": "anthropic", "customer_id": "c"}, {"provider": "openai", "api_key": KEY},
            ]}, headers={"X-Customer-Id": "c"})
        self.assertEqual((response.status_code, response.json()), (400, REFUSED))
        resolve.assert_not_called()
        self.refused_by("model_metadata")

    def test_embedding_probe(self):
        with patch.object(probe_models_module, "resolve_api_key") as resolve:
            response = _client(probe_models_module).post(
                "/probe-embedding-models", json={"vendors": [{"provider": "voyage", "api_key": KEY}]}
            )
        self.assertEqual((response.status_code, response.json()), (400, REFUSED))
        resolve.assert_not_called()
        self.refused_by("embedding_probe")

    def test_model_catalog(self):
        response = _client(models_module).post("/models", json={"vendors": [{"provider": "openai", "api_key": KEY}]})
        self.assertEqual((response.status_code, response.json()), (400, REFUSED))
        self.refused_by("models")


class _Socket:
    def __init__(self, init: dict):
        self.init = json.dumps(init)
        self.sent = []
        self.closed = False

    async def accept(self):
        pass

    async def receive_text(self):
        return self.init

    async def send_text(self, text):
        self.sent.append(json.loads(text))

    async def close(self):
        self.closed = True


class VoiceSessionRefusesABodyKeyTest(unittest.IsolatedAsyncioTestCase):
    async def test_an_init_that_carries_a_key_is_refused_before_any_key_is_resolved(self):
        socket = _Socket({"type": "session.init", "provider": "openai", "customer_id": "c",
                          "llm_credentials": {"openai_api_key": KEY}})
        with patch.object(credentials, "count") as counted, \
                patch.object(session_module, "resolve_api_key") as resolve:
            await session_module.handle_voice_session(socket)
        self.assertEqual(socket.sent, [{"type": "error", "message": "A voice session never carries a key",
                                        "code": "BODY_KEY_NOT_ACCEPTED"}])
        self.assertTrue(socket.closed)
        resolve.assert_not_called()
        self.assertEqual([c.kwargs["source"] for c in counted.call_args_list], ["voice_session"])


if __name__ == "__main__":
    unittest.main()
