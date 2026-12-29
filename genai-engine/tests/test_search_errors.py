"""Unified /search failures: a missing customer setting is a 409 that names
which setting, a PAYGO refusal the proxy's coded answer (429 LIMIT_REACHED
with Retry-After, 503 NO_PLATFORM_KEY) so the proxy relays it to the app,
anything else a generic 500 — never an empty result list."""
import asyncio
import json
import unittest
from datetime import datetime, timedelta, timezone
from unittest.mock import MagicMock, call, patch

from fastapi import HTTPException

from encoding_library.utils.embedding_utils import (
    EmbeddingKeyMissing,
    EmbeddingLimitReached,
    EmbeddingNoPlatformKey,
)
from encoding_library.utils.vector_db import TenantIsolationError, VectorDBNotConfigured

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

    def _search_by_meaning_failing(self, failures: dict, words=(), hits=(), **asked):
        """The answer when the vector search of the collections in `failures` raises; `words` are the rows the search
        by words finds, `hits` those the other collections' vector search does."""
        def by_meaning(collection_name, **_):
            if collection_name in failures:
                raise failures[collection_name]
            return [list(hits)]

        client = MagicMock()
        client.list_collections.return_value = ["conversation_voyage_4", "memory_voyage_4", "instructions_voyage_4"]
        client.describe_collection.return_value = {"description": None}
        client.query.side_effect = lambda collection_name, **_: list(words) if collection_name == "conversation_voyage_4" else []
        client.search.side_effect = by_meaning
        with patch("routes.search.get_milvus_client", return_value=client), patch("routes.search.customer_embedding_model"), \
                patch("routes.search.create_embeddings", return_value=[{"vector": [0.1]}]), patch("routes.search.count") as self.counted:
            found = asyncio.run(signed_call(search, SearchRequest(customer_id="CU-1", query="zebra", **asked)))
        self.part_failed = found["part_failed"]
        return [(hit["key"], hit["match"]) for hit in found["results"]]

    _FAILED_BY_MEANING = call("vector_search_failure_total", source="search")
    _WORDS = {"id": "1", "conversation_key": "C1", "note_value": "a zebra"}

    def test_a_failed_search_by_meaning_leaves_what_the_words_and_the_other_collections_found(self):
        refused = RuntimeError('note_value like "%zebra%"')
        with patch("content_logging.LOG_USER_CONTENT", False), self.assertLogs("routes.search") as logs:
            found = self._search_by_meaning_failing(
                {"conversation_voyage_4": refused}, [self._WORDS], [{"id": "2", "distance": 0.9, "entity": {"memory_key": "M1"}}],
                types=["conversation", "memory"])
        self.assertEqual(sorted(found), [("C1", "keyword"), ("M1", "semantic")])
        self.assertTrue(self.part_failed)
        self.assertEqual(self.counted.call_args_list, [self._FAILED_BY_MEANING])
        told = "\n".join(logs.output)
        self.assertIn("Vector search over 'conversation_voyage_4' failed: RuntimeError", told)
        self.assertNotIn("zebra", told)

    def test_a_search_no_part_of_which_failed_says_so(self):
        self.assertEqual(self._search_by_meaning_failing({}, [self._WORDS], types=["conversation"]), [("C1", "keyword")])
        self.assertIs(self.part_failed, False)

    def test_a_failed_search_by_words_is_told_beside_what_the_meaning_found(self):
        client = MagicMock()
        client.list_collections.return_value = ["memory_voyage_4"]
        client.describe_collection.return_value = {"description": None}
        client.query.side_effect = RuntimeError("down")
        client.search.return_value = [[{"id": "2", "distance": 0.9, "entity": {"memory_key": "M1"}}]]
        with patch("routes.search.get_milvus_client", return_value=client), patch("routes.search.customer_embedding_model"), \
                patch("routes.search.create_embeddings", return_value=[{"vector": [0.1]}]), self.assertLogs("routes.search", "ERROR"):
            found = asyncio.run(signed_call(search, SearchRequest(customer_id="CU-1", query="zebra", types=["memory"])))
        self.assertEqual(([hit["key"] for hit in found["results"]], found["part_failed"]), (["M1"], True))

    def test_a_failed_search_by_meaning_is_an_error_when_nothing_is_found(self):
        with self.assertLogs("routes.search", "ERROR"), self.assertRaises(HTTPException) as failed:
            self._search_by_meaning_failing({"conversation_voyage_4": RuntimeError("down")}, types=["conversation", "memory"])
        self.assertEqual((failed.exception.status_code, failed.exception.detail), (500, "Search failed"))
        self.assertEqual(self.counted.call_args_list, [self._FAILED_BY_MEANING])

    def test_a_refusal_of_the_tenant_guard_is_an_error_whatever_the_words_found(self):
        refused = TenantIsolationError("not scoped to the customer")
        with self.assertLogs("routes.search", "ERROR"), self.assertRaises(HTTPException) as failed:
            self._search_by_meaning_failing({"conversation_voyage_4": refused}, [self._WORDS], types=["conversation"])
        self.assertEqual(failed.exception.status_code, 500)
        # A list of parts is the one it may refuse.
        self.assertEqual(self._search_by_meaning_failing(
            {"instructions_voyage_4": refused}, [self._WORDS], types=["conversation", "parts"], allowed_keys={"parts": ["P1"]}),
            [("C1", "keyword")])

    def test_other_failures_are_a_500(self):
        error = self._search_raising(RuntimeError("zilliz down"))
        self.assertEqual(error.status_code, 500)
        self.assertEqual(error.detail, "Search failed")
