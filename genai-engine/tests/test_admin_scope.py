"""The engine routes that open platform-wide secrets (a platform vector-DB cluster's token, a
platform key) need the signed admin scope, X-Service-Scope: admin, which the proxy sends only from
its system key and model catalog services (UA-679). The embedding probe, the voice client
secret, a voice session and a voice call, which the proxy starts only on the customer's own key,
take a platform key with the scope alone.

Run with `python -m unittest tests.test_admin_scope`.
"""
import json
import unittest
from unittest.mock import AsyncMock, patch

from fastapi.testclient import TestClient

from tests.service_auth_support import guarded_app, signed_client, signed_headers


class AdminScopeTest(unittest.TestCase):
    """The routes that open platform-wide secrets need the signed admin scope."""

    ADMIN = {"X-Service-Scope": "admin"}

    def test_a_platform_cluster_check_needs_the_admin_scope(self):
        import routes.vector_db_clusters as clusters

        client = signed_client(guarded_app(clusters.router))
        with patch.object(clusters, "_row", return_value=None) as row:
            refused = client.post("/vector-db/clusters/check", json={"platform_key_id": "SAK1"})
            row.assert_not_called()
            admitted = client.post("/vector-db/clusters/check", json={"platform_key_id": "SAK1"}, headers=self.ADMIN)
        self.assertEqual((refused.status_code, refused.json()), (403, {"detail": {"code": "SERVICE_SCOPE_REQUIRED"}}))
        self.assertEqual(admitted.status_code, 404)

    def test_validating_a_platform_key_needs_the_admin_scope_and_a_customers_own_does_not(self):
        import routes.validate_key as validate_key

        client = signed_client(guarded_app(validate_key.router))
        with patch.object(validate_key, "platform_key_plaintext", return_value=None) as platform, \
                patch.object(validate_key, "stored_customer_key", return_value=None):
            refused = client.post("/validate-key", json={"provider": "openai", "platform_key_id": "SAK-1"})
            platform.assert_not_called()
            admitted = client.post("/validate-key", json={"provider": "openai", "platform_key_id": "SAK-1"},
                                   headers=self.ADMIN)
            own = client.post("/validate-key", json={"provider": "openai", "customer_id": "CU-1", "stored_vendor": "OPENAI"})
        self.assertEqual((refused.status_code, admitted.status_code, own.status_code), (403, 200, 200))

    def test_platform_model_metadata_needs_the_admin_scope(self):
        import routes.model_metadata as model_metadata

        client = signed_client(guarded_app(model_metadata.router))
        body = {"vendors": [{"provider": "openai", "platform_key_id": "SAK-1"}]}
        with patch.object(model_metadata, "_get_price_map", AsyncMock(return_value={})), \
                patch.object(model_metadata, "_fetch_for_vendor",
                             AsyncMock(return_value=model_metadata.VendorModelMetadata(provider="openai", models=[]))) as fetch:
            refused = client.post("/models/metadata", json=body)
            fetch.assert_not_awaited()
            admitted = client.post("/models/metadata", json=body, headers=self.ADMIN)
        self.assertEqual((refused.status_code, admitted.status_code), (403, 200))

    def test_probing_with_a_platform_embedding_key_needs_the_admin_scope_and_a_customers_own_does_not(self):
        import routes.probe_models as probe_models

        client = signed_client(guarded_app(probe_models.router))
        platform = {"vendors": [{"provider": "voyage", "platform_key_id": "SAK-1"}]}
        own = {"vendors": [{"provider": "voyage", "customer_id": "CU-1"}]}
        with patch.object(probe_models, "_list_provider_models", return_value=["voyage-3"]), \
                patch.object(probe_models, "resolve_api_key", return_value=None) as resolve:
            refused = client.post("/probe-embedding-models", json=platform)
            resolve.assert_not_called()
            admitted = client.post("/probe-embedding-models", json=platform, headers=self.ADMIN)
            customers = client.post("/probe-embedding-models", json=own, headers={"X-Customer-Id": "CU-1"})
        self.assertEqual((refused.status_code, refused.json()), (403, {"detail": {"code": "SERVICE_SCOPE_REQUIRED"}}))
        self.assertEqual((admitted.status_code, customers.status_code), (200, 200))
        self.assertEqual(resolve.call_args_list[-1].args[:3], ("voyage", "CU-1", None))

    def test_a_voice_client_secret_on_a_platform_key_needs_the_admin_scope_and_a_customers_own_does_not(self):
        import routes.realtime_secret as realtime_secret

        client = signed_client(guarded_app(realtime_secret.router))
        body = {"model": "gpt-realtime-2.1", "instructions": "hi"}
        with patch.object(realtime_secret, "resolve_api_key", return_value=None) as resolve:
            refused = client.post("/voice/client-secret", json={**body, "platform_key_id": "SAK-1"})
            resolve.assert_not_called()
            admitted = client.post("/voice/client-secret", json={**body, "platform_key_id": "SAK-1"},
                                   headers=self.ADMIN)
            own = client.post("/voice/client-secret", json={**body, "customer_id": "CU-1"})
        self.assertEqual((refused.status_code, refused.json()), (403, {"detail": {"code": "SERVICE_SCOPE_REQUIRED"}}))
        self.assertEqual((admitted.status_code, own.status_code), (200, 200))
        self.assertEqual(resolve.call_args_list[-1].args, ("openai", "CU-1", None))

    def test_a_voice_session_on_a_platform_key_needs_the_admin_scope(self):
        import routes.voice as voice_route
        import voice.session as session_module

        client = TestClient(guarded_app(voice_route.router))
        init = {"type": "session.init", "provider": "openai", "customer_id": "CU-1", "platform_key_id": "SAK-1"}
        replies = {}
        with patch.object(session_module, "resolve_api_key", return_value=None) as resolve:
            for name, scope in (("refused", None), ("admitted", "admin")):
                headers = signed_headers("GET", "/voice", customer="CU-1", scope=scope)
                with client.websocket_connect("/voice", headers=headers) as socket:
                    socket.send_text(json.dumps(init))
                    replies[name] = socket.receive_json()
                    if name == "refused":
                        resolve.assert_not_called()
        self.assertEqual(replies["refused"].get("code"), "SERVICE_SCOPE_REQUIRED")
        self.assertNotIn("code", replies["admitted"])
        self.assertEqual(resolve.call_args.args, ("openai", "CU-1", "SAK-1"))

    def test_attaching_to_a_voice_call_on_a_platform_key_needs_the_admin_scope(self):
        import routes.call_control as call_control_route

        client = signed_client(guarded_app(call_control_route.router))
        body = {"call_id": "rtc_1", "customer_id": "CU-1"}
        with patch.object(call_control_route, "resolve_api_key", return_value=None) as resolve:
            refused = client.post("/voice/calls/attach", json={**body, "platform_key_id": "SAK-1"})
            resolve.assert_not_called()
            admitted = client.post("/voice/calls/attach", json={**body, "platform_key_id": "SAK-1"}, headers=self.ADMIN)
            own = client.post("/voice/calls/attach", json=body)
        self.assertEqual((refused.status_code, refused.json()), (403, {"detail": {"code": "SERVICE_SCOPE_REQUIRED"}}))
        self.assertEqual((admitted.status_code, own.status_code), (409, 409))
        self.assertEqual(resolve.call_args.args, ("openai", "CU-1", None))


if __name__ == "__main__":
    unittest.main()
