import tracemalloc
import unittest
from unittest import mock

from fastapi.testclient import TestClient

from routes.debug_memory import router
from tests.service_auth_support import guarded_app, signed_client


def _client() -> TestClient:
    return signed_client(guarded_app(router))


class DebugMemoryEndpointTests(unittest.TestCase):
    def setUp(self):
        # The endpoint starts tracing for the life of its process, which here is every later test's too.
        self.addCleanup(tracemalloc.stop)

    def test_disabled_returns_404(self):
        with mock.patch.dict("os.environ", {}, clear=False):
            import os
            os.environ.pop("MEMORY_DEBUG_ENDPOINT", None)
            response = _client().get("/debug/memory")
        self.assertEqual(response.status_code, 404)

    def test_enabled_returns_snapshot(self):
        with mock.patch.dict("os.environ", {"MEMORY_DEBUG_ENDPOINT": "1"}):
            response = _client().get("/debug/memory?top=5", headers={"X-Service-Scope": "admin"})
        self.assertEqual(response.status_code, 200)
        body = response.json()
        self.assertIn("gc", body)
        self.assertIn("traced", body)
        self.assertIn("top_allocations", body)
        self.assertLessEqual(len(body["top_allocations"]), 5)
        for entry in body["top_allocations"]:
            self.assertIn("site", entry)
            self.assertIn("size_bytes", entry)


    def test_enabled_needs_the_signed_admin_scope(self):
        with mock.patch.dict("os.environ", {"MEMORY_DEBUG_ENDPOINT": "1"}):
            response = _client().get("/debug/memory")
        self.assertEqual((response.status_code, response.json()), (403, {"detail": {"code": "SERVICE_SCOPE_REQUIRED"}}))


if __name__ == "__main__":
    unittest.main()
