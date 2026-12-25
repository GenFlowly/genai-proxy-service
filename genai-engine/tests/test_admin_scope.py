"""The engine routes that open platform-wide secrets (a platform vector-DB cluster's token, a
platform key) need the signed admin scope, X-Service-Scope: admin, which the proxy sends only from
its system key and model catalog services (UA-679).

Run with `python -m unittest tests.test_admin_scope`.
"""
import unittest
from unittest.mock import AsyncMock, patch

from tests.service_auth_support import guarded_app, signed_client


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


if __name__ == "__main__":
    unittest.main()
