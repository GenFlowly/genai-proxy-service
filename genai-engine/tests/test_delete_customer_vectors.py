"""/delete-customer-vectors: account deletion's vector purge. It deletes the
customer's rows from every shared collection, drops only that customer's
legacy collections, and leaves other tenants' collections alone."""
import unittest
from unittest.mock import patch

from fastapi import HTTPException

import routes.notes as notes_module
from encoding_library.utils.vector_db import TenantGuardedClient, VectorDBNotConfigured
from routes.notes import (
    DeleteCustomerVectorsRequest,
    DeletePartVectorsRequest,
    delete_customer_vectors,
    delete_part_vectors,
)
from tests.service_auth_support import signed_call


class _FakeMilvus:
    def __init__(self, collections, fail_on=None):
        self._collections = list(collections)
        self._fail_on = fail_on
        self.deletes = []
        self.dropped = []

    def list_collections(self):
        return list(self._collections)

    def delete(self, collection_name, filter):
        if collection_name == self._fail_on:
            raise RuntimeError("cluster unavailable")
        self.deletes.append((collection_name, filter))
        return {"delete_count": 3}

    def drop_collection(self, collection_name):
        self.dropped.append(collection_name)


class DeleteCustomerVectorsTests(unittest.TestCase):
    def _run(self, client, customer_id="CU1"):
        with patch.object(notes_module, "get_milvus_clients_for_delete", return_value=[client]):
            return signed_call(delete_customer_vectors, DeleteCustomerVectorsRequest(customer_id=customer_id))

    def test_deletes_the_customers_rows_from_every_shared_collection(self):
        client = _FakeMilvus([
            "conversation_voyage_4_large", "notes_voyage_4_large",
            "memory_voyage_4_large", "instructions_voyage_4_large", "email_voyage_4_large",
        ])

        result = self._run(client)

        self.assertEqual(result["status"], "success")
        self.assertEqual(len(client.deletes), 5)
        for _, expression in client.deletes:
            self.assertEqual(expression, 'customer_id == "CU1"')
        self.assertEqual(sum(result["deleted"].values()), 15)
        self.assertEqual(client.dropped, [])

    def test_a_data_type_limits_the_delete_to_that_type(self):
        client = _FakeMilvus([
            "conversation_voyage_4_large", "memory_voyage_4_large", "CU1_conversation_minilm", "CU1_notes_minilm",
        ])

        with patch.object(notes_module, "get_milvus_clients_for_delete", return_value=[client]):
            result = signed_call(delete_customer_vectors,
                DeleteCustomerVectorsRequest(customer_id="CU1", data_type="conversation")
            )

        self.assertEqual([name for name, _ in client.deletes], ["conversation_voyage_4_large"])
        self.assertEqual(client.dropped, ["CU1_conversation_minilm"])
        self.assertEqual(result["deleted"], {"conversation_voyage_4_large": 3})

    def test_drops_only_this_customers_legacy_collections(self):
        client = _FakeMilvus(["CU1_notes_minilm", "CU1_memory", "CU10_notes_minilm", "CU2_notes_minilm", "unrelated"])

        result = self._run(client)

        self.assertEqual(client.dropped, ["CU1_notes_minilm", "CU1_memory"])
        self.assertEqual(result["dropped"], ["CU1_notes_minilm", "CU1_memory"])
        self.assertEqual(client.deletes, [])

    def test_no_vector_db_means_nothing_to_delete(self):
        with patch.object(notes_module, "get_milvus_clients_for_delete", side_effect=VectorDBNotConfigured("none")):
            result = signed_call(delete_customer_vectors, DeleteCustomerVectorsRequest(customer_id="CU1"))

        self.assertEqual(result, {"status": "success", "deleted": {}, "dropped": []})

    def test_a_failure_is_an_error_so_the_caller_retries(self):
        client = _FakeMilvus(["notes_voyage_4_large"], fail_on="notes_voyage_4_large")

        with self.assertRaises(HTTPException) as raised:
            self._run(client)

        self.assertEqual(raised.exception.status_code, 500)

    def test_refuses_an_id_that_could_widen_the_legacy_prefix(self):
        for bad, status in (("", 403), ("CU1_", 400), ("CU*", 400), ("a/b", 400), ("x" * 65, 400)):
            with self.subTest(customer_id=bad):
                client = _FakeMilvus(["CU1_notes_minilm"])
                with self.assertRaises(HTTPException) as raised:
                    self._run(client, customer_id=bad)
                self.assertEqual(raised.exception.status_code, status)
                self.assertEqual(client.dropped, [])


class PlatformClusterDeleteTests(unittest.TestCase):
    """A PAYGO customer's vectors on a shared platform cluster: only their
    rows go, through the tenant guard, and nothing is dropped there."""

    def test_only_the_customers_rows_go_from_a_platform_cluster(self):
        platform = _FakeMilvus(["notes_voyage_4_large", "CU1_notes_minilm", "memory_voyage_4_large"])
        guarded = TenantGuardedClient(platform, "CU1", "SAKcluster000001")

        with patch.object(notes_module, "get_milvus_clients_for_delete", return_value=[guarded]):
            result = signed_call(delete_customer_vectors, DeleteCustomerVectorsRequest(customer_id="CU1"))

        self.assertEqual(
            [("notes_voyage_4_large", 'customer_id == "CU1"'), ("memory_voyage_4_large", 'customer_id == "CU1"')],
            platform.deletes,
        )
        self.assertEqual(platform.dropped, [])
        self.assertEqual(result["dropped"], [])

    def test_own_and_platform_clusters_are_both_swept(self):
        own = _FakeMilvus(["notes_voyage_4_large", "CU1_notes_minilm"])
        platform = _FakeMilvus(["notes_voyage_4_large"])
        clients = [own, TenantGuardedClient(platform, "CU1", "SAKcluster000001")]

        with patch.object(notes_module, "get_milvus_clients_for_delete", return_value=clients):
            result = signed_call(delete_customer_vectors, DeleteCustomerVectorsRequest(customer_id="CU1"))

        self.assertEqual(own.deletes, [("notes_voyage_4_large", 'customer_id == "CU1"')])
        self.assertEqual(own.dropped, ["CU1_notes_minilm"])
        self.assertEqual(platform.deletes, [("notes_voyage_4_large", 'customer_id == "CU1"')])
        self.assertEqual(result["deleted"], {"notes_voyage_4_large": 6})

    def test_an_unreachable_platform_cluster_is_an_error_so_the_caller_retries(self):
        from encoding_library.utils.platform_vector_db import PlatformClusterUnavailable

        with patch.object(notes_module, "get_milvus_clients_for_delete",
                          side_effect=PlatformClusterUnavailable("gone")), \
                self.assertRaises(HTTPException) as raised:
            signed_call(delete_customer_vectors, DeleteCustomerVectorsRequest(customer_id="CU1"))

        self.assertEqual(raised.exception.status_code, 500)


class DeletePartVectorsTests(unittest.TestCase):
    """/delete-part-vectors: a deleted part's chunks go from the instructions
    collections and any parts ones, only the customer's rows, on each cluster
    they may be on."""

    def _run(self, clients, part_key="PRT-1"):
        with patch.object(notes_module, "get_milvus_clients_for_delete", return_value=clients):
            return signed_call(delete_part_vectors, DeletePartVectorsRequest(customer_id="CU1", part_key=part_key))

    def test_only_the_collections_that_hold_parts_lose_the_parts_rows(self):
        own = _FakeMilvus(["parts_voyage_4_large", "instructions_voyage_4_large", "notes_voyage_4_large"])
        platform = _FakeMilvus(["parts_voyage_4_large"])

        result = self._run([own, TenantGuardedClient(platform, "CU1", "SAKcluster000001")])

        its_rows = 'customer_id == "CU1" and (part_key == "PRT-1")'
        self.assertEqual(own.deletes, [("parts_voyage_4_large", its_rows), ("instructions_voyage_4_large", its_rows)])
        self.assertEqual(platform.deletes, [("parts_voyage_4_large", its_rows)])
        self.assertEqual(result, {"status": "success",
                                  "deleted": {"parts_voyage_4_large": 6, "instructions_voyage_4_large": 3}})

    def test_the_key_is_escaped(self):
        own = _FakeMilvus(["parts_voyage_4_large"])
        self._run([own], part_key='PRT-"x')
        self.assertEqual(own.deletes[0][1], 'customer_id == "CU1" and (part_key == "PRT-\\"x")')

    def test_a_part_key_is_required_and_no_vector_db_has_nothing_to_delete(self):
        with self.assertRaises(HTTPException) as raised:
            signed_call(delete_part_vectors, DeletePartVectorsRequest(customer_id="CU1", part_key=""))
        self.assertEqual(raised.exception.status_code, 400)
        with patch.object(notes_module, "get_milvus_clients_for_delete", side_effect=VectorDBNotConfigured("none")):
            result = signed_call(delete_part_vectors, DeletePartVectorsRequest(customer_id="CU1", part_key="PRT-1"))
        self.assertEqual(result, {"status": "success", "deleted": {}})

    def test_the_account_purge_takes_the_parts_collections_too(self):
        own = _FakeMilvus(["parts_voyage_4_large"])
        with patch.object(notes_module, "get_milvus_clients_for_delete", return_value=[own]):
            signed_call(delete_customer_vectors, DeleteCustomerVectorsRequest(customer_id="CU1"))
        self.assertEqual(own.deletes, [("parts_voyage_4_large", 'customer_id == "CU1"')])


if __name__ == "__main__":
    unittest.main()
