"""Row-filter selection for unified /search: customer partition by default,
group-key allow-list for types whose access control the caller owns
(instructions and parts, whose rows live under their creators)."""
import asyncio
import unittest
from unittest.mock import patch

from encoding_library.utils.vector_db import customer_filter

from routes.search import SearchRequest, _row_filter, search
from tests.service_auth_support import signed_call


def _req(**kwargs) -> SearchRequest:
    return SearchRequest(customer_id="CU-1", query="how do I write tests", **kwargs)


class RowFilterTests(unittest.TestCase):
    def test_defaults_to_customer_scope(self):
        self.assertEqual(_row_filter(_req(), "instructions"), customer_filter("CU-1"))
        self.assertEqual(_row_filter(_req(), "parts"), customer_filter("CU-1"))

    def test_allow_listed_type_matches_by_group_key(self):
        req = _req(allowed_keys={"instructions": ["INS-1", "INS-2"]})
        self.assertEqual(_row_filter(req, "instructions"), 'instruction_key in ["INS-1", "INS-2"]')

    def test_allow_listed_parts_match_by_part_key(self):
        req = _req(allowed_keys={"parts": ["PRT-1", "PRT-2"]})
        self.assertEqual(_row_filter(req, "parts"), 'part_key in ["PRT-1", "PRT-2"]')

    def test_types_outside_the_allow_list_keep_customer_scope(self):
        req = _req(allowed_keys={"instructions": ["INS-1"]})
        self.assertEqual(_row_filter(req, "conversation"), customer_filter("CU-1"))
        self.assertEqual(_row_filter(_req(allowed_keys={"parts": ["PRT-1"]}), "instructions"), customer_filter("CU-1"))

    def test_empty_allow_list_skips_the_collection(self):
        # Caller can access nothing of this type: no filter at all (skip), never
        # a fall-through to customer scope.
        self.assertIsNone(_row_filter(_req(allowed_keys={"instructions": []}), "instructions"))
        self.assertIsNone(_row_filter(_req(allowed_keys={"parts": []}), "parts"))

    def test_type_without_group_field_cannot_be_key_filtered(self):
        # email rows group by row id, not a group field — an allow-list on them
        # must skip rather than silently widen to customer scope.
        self.assertIsNone(_row_filter(_req(allowed_keys={"email": ["msg-1"]}), "email"))

    def test_keys_are_escaped_for_the_filter_expression(self):
        req = _req(allowed_keys={"instructions": ['a"b\\c']})
        self.assertEqual(_row_filter(req, "instructions"), 'instruction_key in ["a\\"b\\\\c"]')
        self.assertEqual(_row_filter(_req(allowed_keys={"parts": ['a"b']}), "parts"), 'part_key in ["a\\"b"]')


class _FakeMilvus:
    COLLECTIONS = ["parts_voyage_4_large", "instructions_voyage_4_large", "notes_voyage_4_large"]

    def __init__(self, hits):
        self.hits = hits
        self.searches = []

    def list_collections(self):
        return list(self.COLLECTIONS)

    def describe_collection(self, name):
        return {"description": None}

    def search(self, collection_name, data, filter, limit, output_fields):
        self.searches.append((collection_name, filter, tuple(output_fields)))
        return [self.hits.get(collection_name, [])]


class PartsSearchTests(unittest.TestCase):
    def _search(self, client, **kwargs):
        with patch("routes.search.get_milvus_client", return_value=client), \
                patch("routes.search.customer_embedding_model"), \
                patch("routes.search.create_embeddings", return_value=[{"vector": [0.1, 0.2]}]):
            return asyncio.run(signed_call(search, SearchRequest(customer_id="CU-1", query="cite sources", **kwargs)))

    def test_parts_are_searched_by_their_allow_list_and_grouped_by_part(self):
        client = _FakeMilvus({"parts_voyage_4_large": [
            {"id": "PRT-2_0", "distance": 0.71, "entity": {"part_key": "PRT-2", "note_value": "Cite", "title": "Citations"}},
            {"id": "PRT-2_1", "distance": 0.83, "entity": {"part_key": "PRT-2", "note_value": "Every claim", "title": "Citations"}},
            {"id": "PRT-1_0", "distance": 0.52, "entity": {"part_key": "PRT-1", "note_value": "Tone", "title": "Tone"}},
        ]})

        results = self._search(client, types=["parts"], allowed_keys={"parts": ["PRT-1", "PRT-2"]})["results"]

        self.assertEqual([(name, f) for name, f, _ in client.searches],
                         [("parts_voyage_4_large", 'part_key in ["PRT-1", "PRT-2"]')])
        self.assertIn("part_key", client.searches[0][2])
        self.assertEqual([(r["type"], r["key"], r["matched_chunks"]) for r in results],
                         [("parts", "PRT-2", 2), ("parts", "PRT-1", 1)])
        self.assertEqual(results[0]["snippet"], "Every claim")

    def test_an_empty_allow_list_skips_the_parts_collection(self):
        client = _FakeMilvus({})

        result = self._search(client, types=["parts"], allowed_keys={"parts": []})

        self.assertEqual(result, {"results": []})
        self.assertEqual(client.searches, [])


if __name__ == "__main__":
    unittest.main()
