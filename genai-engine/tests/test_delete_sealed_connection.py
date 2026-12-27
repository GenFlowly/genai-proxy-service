"""Every delete route on a customer whose vector DB connection was sealed on the
device: the vectors go, and a connection that can't be used is a failure the
proxy retries, never "nothing to delete" (UA-809).

Run with `python -m unittest tests.test_delete_sealed_connection`.
"""
import json
import socket
import unittest
from unittest.mock import patch

from fastapi import HTTPException

import routes.notes as notes
from encoding_library.utils import platform_vector_db, sealed_keys, vector_db
from tests.service_auth_support import signed_call

SEALED_ROW = {"endpoint": sealed_keys.SEALED_PREFIX + "e30=", "vendor": "ZILLIZ"}
CONNECTION = json.dumps({"endpoint": "https://cluster.example.zillizcloud.com", "token": "t"})
PUBLIC = [(socket.AF_INET, socket.SOCK_STREAM, 6, "", ("8.8.8.8", 443))]
KEY = "3f2b8c1e-0000-4000-8000-000000000001"

ROUTES = {
    "notes": (notes.delete_note_vectors, notes.DeleteNoteVectorsRequest(customer_id="CU1", note_key=KEY)),
    "memory": (notes.delete_memory_vectors, notes.DeleteMemoryVectorsRequest(customer_id="CU1", memory_key=KEY)),
    "instructions": (notes.delete_instruction_vectors,
                     notes.DeleteInstructionVectorsRequest(customer_id="CU1", instruction_key=KEY)),
    "parts": (notes.delete_part_vectors, notes.DeletePartVectorsRequest(customer_id="CU1", part_key=KEY)),
    "conversation": (notes.delete_conversation_vectors,
                     notes.DeleteConversationVectorsRequest(customer_id="CU1", conversation_key=KEY)),
    "account": (notes.delete_customer_vectors, notes.DeleteCustomerVectorsRequest(customer_id="CU1")),
}


class _Milvus:
    def __init__(self):
        self.deleted = []

    def list_collections(self):
        return [f"{kind}_voyage_4_large" for kind in ("notes", "memory", "instructions", "parts", "conversation")]

    def delete(self, collection_name, filter):
        self.deleted.append((collection_name, filter))
        return {"delete_count": 1}


class SealedConnectionDeleteTests(unittest.TestCase):
    def _delete(self, name, row, opened=CONNECTION):
        cluster = _Milvus()
        route, request = ROUTES[name]
        opening = {"side_effect": opened} if isinstance(opened, Exception) else {"return_value": opened}
        with patch.object(vector_db, "_config_item", return_value=row), \
                patch.object(sealed_keys, "open_sealed", **opening), \
                patch.object(vector_db, "_cached_milvus_client", return_value=cluster), \
                patch.object(vector_db, "_record_vector_db_op"), \
                patch.object(platform_vector_db, "deletable_cluster", return_value=None), \
                patch.object(socket, "getaddrinfo", return_value=PUBLIC):
            try:
                return signed_call(route, request), cluster.deleted
            except HTTPException as refused:
                return refused, cluster.deleted

    def test_the_vectors_are_deleted_and_only_this_customers(self):
        for name in ROUTES:
            with self.subTest(route=name):
                answer, deleted = self._delete(name, SEALED_ROW)
                self.assertEqual(answer["status"], "success")
                self.assertEqual(len(deleted), 5 if name == "account" else 1)
                for collection, scope in deleted:
                    self.assertIn('customer_id == "CU1"', scope)
                    if name != "account":
                        self.assertTrue(collection.startswith(name))

    def test_a_connection_that_can_not_be_used_fails_the_delete(self):
        rows = {
            "sealed for another row": (SEALED_ROW, sealed_keys.SealedValueError("no")),
            "without its token": ({"endpoint": "enc", "vendor": "ZILLIZ"}, CONNECTION),
        }
        for name in ROUTES:
            for case, (row, opened) in rows.items():
                with self.subTest(route=name, connection=case):
                    answer, deleted = self._delete(name, row, opened)
                    self.assertIsInstance(answer, HTTPException)
                    self.assertEqual(answer.status_code, 500)
                    self.assertEqual(deleted, [])

    def test_a_customer_without_a_vector_db_has_nothing_to_delete(self):
        for name in ROUTES:
            with self.subTest(route=name):
                answer, deleted = self._delete(name, {})
                self.assertEqual(answer["status"], "success")
                self.assertEqual(deleted, [])


if __name__ == "__main__":
    unittest.main()
