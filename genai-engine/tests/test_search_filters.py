"""Row-filter selection for unified /search: customer partition by default,
group-key allow-list for types whose access control the caller owns
(instructions and parts, whose rows live under their creators). Notes left in
a vector DB are never searched."""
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
        self.assertEqual(_row_filter(_req(), "conversation", "conversation"), customer_filter("CU-1"))
        self.assertEqual(_row_filter(_req(), "parts", "parts"), customer_filter("CU-1"))

    def test_an_instructions_collection_gives_each_type_its_own_rows(self):
        self.assertEqual(_row_filter(_req(), "instructions", "instructions"), customer_filter("CU-1", 'instruction_key != ""'))
        self.assertEqual(_row_filter(_req(), "instructions", "parts"), customer_filter("CU-1", 'instruction_key == ""'))

    def test_a_further_condition_stays_in_the_one_group_the_tenant_guard_accepts(self):
        self.assertEqual(_row_filter(_req(), "instructions", "parts", "version > 1"),
                         customer_filter("CU-1", 'instruction_key == "" and version > 1'))
        self.assertEqual(_row_filter(_req(), "memory", "memory", "version > 1"), customer_filter("CU-1", "version > 1"))
        self.assertEqual(_row_filter(_req(allowed_keys={"parts": ["PRT-1"]}), "instructions", "parts", "version > 1"),
                         'part_key in ["PRT-1"] and (version > 1)')

    def test_allow_listed_type_matches_by_group_key(self):
        req = _req(allowed_keys={"instructions": ["INS-1", "INS-2"]})
        self.assertEqual(_row_filter(req, "instructions", "instructions"), 'instruction_key in ["INS-1", "INS-2"]')

    def test_allow_listed_parts_match_by_part_key(self):
        req = _req(allowed_keys={"parts": ["PRT-1", "PRT-2"]})
        for collection_type in ("instructions", "parts"):
            self.assertEqual(_row_filter(req, collection_type, "parts"), 'part_key in ["PRT-1", "PRT-2"]')

    def test_types_outside_the_allow_list_keep_customer_scope(self):
        req = _req(allowed_keys={"instructions": ["INS-1"]})
        self.assertEqual(_row_filter(req, "conversation", "conversation"), customer_filter("CU-1"))
        self.assertEqual(_row_filter(_req(allowed_keys={"parts": ["PRT-1"]}), "instructions", "instructions"),
                         customer_filter("CU-1", 'instruction_key != ""'))

    def test_empty_allow_list_skips_the_collection(self):
        # Caller can access nothing of this type: no filter at all (skip), never
        # a fall-through to customer scope.
        self.assertIsNone(_row_filter(_req(allowed_keys={"instructions": []}), "instructions", "instructions"))
        self.assertIsNone(_row_filter(_req(allowed_keys={"parts": []}), "parts", "parts"))
        self.assertIsNone(_row_filter(_req(allowed_keys={"parts": []}), "instructions", "parts"))

    def test_an_empty_key_is_never_asked_for(self):
        # An empty instruction_key is what every customer's parts have.
        self.assertIsNone(_row_filter(_req(allowed_keys={"instructions": [""]}), "instructions", "instructions"))
        self.assertEqual(_row_filter(_req(allowed_keys={"instructions": ["", "INS-1"]}), "instructions", "instructions"),
                         'instruction_key in ["INS-1"]')

    def test_type_without_group_field_cannot_be_key_filtered(self):
        # email rows group by row id, not a group field — an allow-list on them
        # must skip rather than silently widen to customer scope.
        self.assertIsNone(_row_filter(_req(allowed_keys={"email": ["msg-1"]}), "email", "email"))

    def test_keys_are_escaped_for_the_filter_expression(self):
        req = _req(allowed_keys={"instructions": ['a"b\\c']})
        self.assertEqual(_row_filter(req, "instructions", "instructions"), 'instruction_key in ["a\\"b\\\\c"]')
        self.assertEqual(_row_filter(_req(allowed_keys={"parts": ['a"b']}), "parts", "parts"), 'part_key in ["a\\"b"]')


class _FakeMilvus:
    COLLECTIONS = ["parts_voyage_4_large", "instructions_voyage_4_large", "notes_voyage_4_large", "email_voyage_4_large"]

    def __init__(self, hits):
        self.hits = hits
        self.searches = []

    def list_collections(self, timeout=None):
        return list(self.COLLECTIONS)

    def describe_collection(self, name, timeout=None):
        return {"description": None}

    def query(self, collection_name, filter, output_fields, limit, timeout=None):
        return []

    def search(self, collection_name, data, filter, limit, output_fields, timeout=None):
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
                         [("parts_voyage_4_large", 'part_key in ["PRT-1", "PRT-2"]'),
                          ("instructions_voyage_4_large", 'part_key in ["PRT-1", "PRT-2"]')])
        self.assertIn("part_key", client.searches[0][2])
        self.assertEqual([(r["type"], r["key"], r["matched_chunks"]) for r in results],
                         [("parts", "PRT-2", 2), ("parts", "PRT-1", 1)])
        self.assertEqual(results[0]["snippet"], "Every claim")

    def test_an_empty_allow_list_searches_no_collection(self):
        client = _FakeMilvus({})

        result = self._search(client, types=["parts"], allowed_keys={"parts": []})

        self.assertEqual(result, {"results": [], "part_failed": False})
        self.assertEqual(client.searches, [])

    def test_the_notes_and_emails_left_in_a_vector_db_are_never_searched(self):
        note = {"id": "N-1_0", "distance": 0.9, "entity": {"note_key": "N-1", "note_value": "Cite", "title": "Old note"}}
        email = {"id": "CU-1:<m1>", "distance": 0.9, "entity": {"note_value": "Cite", "subject": "Old email"}}
        # The instructions' collection is searched for its instructions, and again for its parts.
        others = [name for name in _FakeMilvus.COLLECTIONS if not name.startswith(("notes_", "email_"))
                  for _ in range(2 if name.startswith("instructions_") else 1)]
        for types, searched in ((None, others), (["notes", "instructions"], ["instructions_voyage_4_large"]), (["notes", "email"], [])):
            with self.subTest(types=types):
                client = _FakeMilvus({"notes_voyage_4_large": [note], "email_voyage_4_large": [email]})
                self.assertEqual(self._search(client, types=types), {"results": [], "part_failed": False})
                self.assertEqual([name for name, _, _ in client.searches], searched)


if __name__ == "__main__":
    unittest.main()
