"""Every delete route on a customer whose vector DB connection was sealed on the
device: the vectors go, on their own cluster and on ours. A cluster of theirs
that can't be used is a failure, never "nothing to delete", and keeps nothing
of theirs on ours (UA-809).

Run with `python -m unittest tests.test_delete_sealed_connection`.
"""
import json
import socket
import unittest
from types import SimpleNamespace
from unittest.mock import patch

from fastapi import HTTPException

import routes.notes as notes
from encoding_library.utils import platform_vector_db, retry, sealed_keys, vector_db
from tests.service_auth_support import signed_call

SEALED_ROW = {"endpoint": sealed_keys.SEALED_PREFIX + "e30=", "vendor": "ZILLIZ"}
CONNECTION = json.dumps({"endpoint": "https://cluster.example.zillizcloud.com", "token": "t"})
PLATFORM = "https://platform.example.zillizcloud.com"
PUBLIC = [(socket.AF_INET, socket.SOCK_STREAM, 6, "", ("8.8.8.8", 443))]
PRIVATE = [(socket.AF_INET, socket.SOCK_STREAM, 6, "", ("10.0.0.9", 443))]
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
KINDS = ("notes", "memory", "instructions", "parts", "conversation")
# Where a kind's rows can be, and the field that names one of them: an instructions collection holds parts too.
HELD_IN = {**{kind: {f"{kind}_voyage_4_large"} for kind in KINDS},
           "parts": {"instructions_voyage_4_large", "parts_voyage_4_large"},
           "account": {f"{kind}_voyage_4_large" for kind in KINDS}}
KEY_FIELDS = {"notes": "note_key", "memory": "memory_key", "instructions": "instruction_key", "parts": "part_key",
              "conversation": "conversation_key"}


class _Milvus:
    def __init__(self, down=False):
        self.deleted = []
        self.down = down

    def list_collections(self):
        if self.down:
            raise RuntimeError("cluster unavailable")
        return [f"{kind}_voyage_4_large" for kind in KINDS]

    def delete(self, collection_name, filter):
        self.deleted.append((collection_name, filter))
        return {"delete_count": 1}


class SealedConnectionDeleteTests(unittest.TestCase):
    def _delete(self, name, row, opened=CONNECTION, resolves=PUBLIC, own_down=False, on_platform=False):
        """(answer, what was deleted on their own cluster, and on ours)."""
        own, ours = _Milvus(own_down), _Milvus()
        cluster = SimpleNamespace(cluster_id="pc-1", endpoint=PLATFORM, token="pt") if on_platform else None
        route, request = ROUTES[name]

        def effect(value):
            return {"side_effect": value} if isinstance(value, Exception) else {"return_value": value}

        with patch.object(vector_db, "_config_item", return_value=row), \
                patch.object(sealed_keys, "open_sealed", **effect(opened)), \
                patch.object(vector_db, "kms_client", None), \
                patch.object(vector_db, "_cached_milvus_client",
                             side_effect=lambda endpoint, token: ours if endpoint.startswith(PLATFORM) else own), \
                patch.object(vector_db, "_record_vector_db_op"), patch.object(vector_db, "_record_cluster_op"), \
                patch.object(retry.time, "sleep"), \
                patch.object(platform_vector_db, "deletable_cluster", return_value=cluster), \
                patch.object(socket, "getaddrinfo", **effect(resolves)):
            try:
                answer = signed_call(route, request)
            except HTTPException as failed:
                answer = failed
        return answer, own.deleted, ours.deleted

    def _assert_only_theirs(self, name, deleted):
        theirs = f'customer_id == "CU1" and ({KEY_FIELDS[name]} == "{KEY}")' if name != "account" else 'customer_id == "CU1"'
        self.assertEqual(sorted(deleted), sorted((collection, theirs) for collection in HELD_IN[name]))

    def test_the_vectors_are_deleted_and_only_this_customers(self):
        for name in ROUTES:
            with self.subTest(route=name):
                answer, own, _ = self._delete(name, SEALED_ROW)
                self.assertEqual(answer["status"], "success")
                self._assert_only_theirs(name, own)

    def test_both_clusters_are_cleared_when_the_customer_has_two(self):
        for name in ROUTES:
            with self.subTest(route=name):
                answer, own, ours = self._delete(name, SEALED_ROW, on_platform=True)
                self.assertEqual(answer["status"], "success")
                self._assert_only_theirs(name, own)
                self._assert_only_theirs(name, ours)

    def test_an_own_cluster_that_can_not_be_used_fails_the_delete_and_ours_is_cleared(self):
        cases = {
            "sealed for another row": {"row": SEALED_ROW, "opened": sealed_keys.SealedValueError("no")},
            "without its token": {"row": {"endpoint": "enc", "vendor": "ZILLIZ"}},
            "a name that does not resolve": {"row": SEALED_ROW, "resolves": socket.gaierror("no")},
            "a private address": {"row": SEALED_ROW, "resolves": PRIVATE},
            "a cluster that is down": {"row": SEALED_ROW, "own_down": True},
        }
        for name in ROUTES:
            for case, state in cases.items():
                for on_platform in (False, True):
                    with self.subTest(route=name, own=case, on_platform=on_platform):
                        answer, own, ours = self._delete(name, on_platform=on_platform, **state)
                        self.assertIsInstance(answer, HTTPException)
                        self.assertEqual(answer.status_code, 500)
                        self.assertEqual(own, [])
                        if on_platform:
                            self._assert_only_theirs(name, ours)

    def test_a_customer_on_our_cluster_alone_is_cleared(self):
        for name in ROUTES:
            with self.subTest(route=name):
                answer, _, ours = self._delete(name, {}, on_platform=True)
                self.assertEqual(answer["status"], "success")
                self._assert_only_theirs(name, ours)

    def test_a_customer_without_a_vector_db_has_nothing_to_delete(self):
        for name in ROUTES:
            with self.subTest(route=name):
                answer, own, ours = self._delete(name, {})
                self.assertEqual(answer["status"], "success")
                self.assertEqual((own, ours), ([], []))


if __name__ == "__main__":
    unittest.main()
