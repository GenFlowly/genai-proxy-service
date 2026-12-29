"""Unified /search failures: a missing customer setting is a 409 that names
which setting, a PAYGO refusal the proxy's coded answer (429 LIMIT_REACHED
with Retry-After, 503 NO_PLATFORM_KEY) so the proxy relays it to the app,
anything else a generic 500 — never an empty result list."""
import asyncio
import json
import unittest
from datetime import datetime, timedelta, timezone
from unittest.mock import patch

from fastapi import HTTPException

from encoding_library.utils.embedding_utils import (
    EmbeddingKeyMissing,
    EmbeddingLimitReached,
    EmbeddingNoPlatformKey,
)
from encoding_library.utils.vector_db import VectorDBNotConfigured

from routes.search import SearchRequest, search
from tests.service_auth_support import signed_call


class SearchErrorTests(unittest.TestCase):
    def _search_raising(self, error: Exception) -> HTTPException:
        with patch("routes.search.get_milvus_client", side_effect=error):
            with self.assertRaises(HTTPException) as caught:
                asyncio.run(signed_call(search, SearchRequest(customer_id="CU-1", query="tests")))
        return caught.exception

    def test_no_vector_db_is_a_409_naming_the_setting(self):
        error = self._search_raising(VectorDBNotConfigured("CU-1"))
        self.assertEqual(error.status_code, 409)
        self.assertEqual(error.detail["error_type"], "vector_db_not_configured")
        self.assertEqual(error.detail["code"], "SEARCH_VECTOR_DB_NOT_CONFIGURED")
        self.assertEqual(error.detail["message"], "Search needs a vector database. Set one up in Settings.")
        self.assertNotIn("CU-1", json.dumps(error.detail))

    def test_missing_embedding_key_is_a_409_naming_the_setting(self):
        error = self._search_raising(EmbeddingKeyMissing("voyage"))
        self.assertEqual(error.status_code, 409)
        self.assertEqual(error.detail["error_type"], "embedding_key_missing")
        self.assertEqual(error.detail["code"], "SEARCH_EMBEDDING_KEY_MISSING")
        self.assertIn("embedding provider", error.detail["message"])

    def _search_answering(self, error: Exception):
        with patch("routes.search.get_milvus_client", side_effect=error):
            return asyncio.run(signed_call(search, SearchRequest(customer_id="CU-1", query="tests")))

    def test_a_free_cap_is_a_coded_429_until_the_reset(self):
        resets_at = (datetime.now(timezone.utc) + timedelta(hours=2)).replace(microsecond=0)
        response = self._search_answering(EmbeddingLimitReached("voyage", "daily_requests", resets_at))

        self.assertEqual(response.status_code, 429)
        body = json.loads(response.body)
        self.assertEqual(body["code"], "LIMIT_REACHED")
        self.assertEqual(body["params"], {
            "cap": "daily_requests", "resetsAt": resets_at.isoformat().replace("+00:00", "Z")})
        self.assertTrue(7190 <= int(response.headers["Retry-After"]) <= 7200)

    def test_no_platform_key_is_a_coded_503(self):
        response = self._search_answering(EmbeddingNoPlatformKey("voyage"))

        self.assertEqual(response.status_code, 503)
        self.assertEqual(json.loads(response.body)["code"], "NO_PLATFORM_KEY")
        self.assertNotIn("Retry-After", response.headers)

    def test_a_text_that_is_not_unicode_is_a_400_before_anything_is_asked(self):
        """JSON can hold half of a surrogate pair; no vendor or database takes it."""
        for asked in ({"query": "zeb\ud800ra"}, {"query": "zebra", "allowed_keys": {"parts": ["P\udfff"]}}):
            with self.subTest(asked=ascii(asked)), patch("routes.search.get_milvus_client") as client, self.assertRaises(HTTPException) as refused:
                asyncio.run(signed_call(search, SearchRequest(customer_id="CU-1", **asked)))
            self.assertEqual(refused.exception.status_code, 400)
            json.dumps(refused.exception.detail).encode()
            self.assertNotIn("zeb", refused.exception.detail)
            client.assert_not_called()

    def test_other_failures_are_a_500(self):
        error = self._search_raising(RuntimeError("zilliz down"))
        self.assertEqual(error.status_code, 500)
        self.assertEqual(error.detail, "Search failed")
