"""The clusters a deletion goes to: ours first, then the customer's own, which
is opened when ours has been cleared. A customer whose own cannot be used has
nothing left on ours, and is never told that the deletion is done."""
import json
import os
import unittest
from unittest import mock

import pymilvus
from conformance.fake_milvus import FakeMilvus
from cryptography.exceptions import InvalidTag
from test_platform_vector_db import ResolutionTestBase
from test_sealed_keys import KEY_ID, FakeKMS, seal

from encoding_library.adapters.zilliz import ZillizVectors
from encoding_library.core.registry import ModelSpec
from encoding_library.core.types import VectorRow
from encoding_library.utils import platform_vector_db, retry, sealed_keys, secrets_cache, vector_db

ASSIGNED = "SAKfree00000001"
OWN = "https://in01.zillizcloud.com"
SPEC = ModelSpec(id="voyage/voyage-4-large", vendor="voyage", name="voyage-4-large", dims=2, max_tokens=100)


def sealed(customer="CU1", **document):
    return seal(json.dumps({"endpoint": OWN, "token": "own-token", **document}), sealed_keys.vector_db_aad(customer, "ZILLIZ"))


class ClustersToDeleteFromTest(ResolutionTestBase):
    def setUp(self):
        self.own, self.ours, self.opened, self.down = FakeMilvus(), FakeMilvus(), [], False
        for cluster in (self.own, self.ours):
            for customer in ("CU1", "CU2"):
                ZillizVectors(lambda _, cluster=cluster: cluster).upsert(
                    customer, "memory", SPEC, [VectorRow("n", 0, [1.0, 0.0], text="a text")])
        super().setUp()
        secrets_cache.cache.clear()
        self.addCleanup(secrets_cache.cache.clear)
        self.kms = FakeKMS()

        def connect(uri, token, timeout, secure):
            self.opened.append(uri)
            if uri.startswith(OWN) and self.down:
                raise OSError("closed")
            return self.own if uri.startswith(OWN) else self.ours

        for patch in (mock.patch.object(pymilvus, "MilvusClient", connect), mock.patch.object(retry.time, "sleep"),
                      mock.patch.object(vector_db, "kms_client", self.kms),
                      mock.patch.dict(os.environ, {"SEALING_KMS_KEY_ID": KEY_ID})):
            patch.start()
            self.addCleanup(patch.stop)

    def row(self, *, assigned=False, **fields):
        self.config["CU1"] = {"customerId": "CU1", "vendor": "ZILLIZ", **fields,
                              **({"platformClusterId": ASSIGNED} if assigned else {})}

    def delete(self):
        """As a host does: one cluster after the other."""
        return sum(ZillizVectors(lambda _, client=client: client).delete("CU1", "memory")
                   for client in vector_db.get_milvus_clients_for_delete("CU1"))

    def left(self, cluster):
        return sorted(row["customer_id"] for collection in cluster.collections.values() for row in collection.rows)

    def test_a_connection_sealed_on_the_device_is_deleted_from(self):
        self.row(endpoint=sealed())
        self.assertEqual(self.delete(), 1)
        self.assertEqual((self.left(self.own), self.left(self.ours)), (["CU2"], ["CU1", "CU2"]))
        self.assertEqual(self.opened, [OWN + ":443"])

    def test_both_are_deleted_from_and_ours_is_the_first(self):
        self.row(endpoint=sealed(), assigned=True)
        ours, own = vector_db.get_milvus_clients_for_delete("CU1")
        self.assertEqual((vector_db.is_platform_client(ours), vector_db.is_platform_client(own)), (True, False))
        # Theirs is not looked at before the first call on it.
        self.assertEqual((len(self.opened), self.kms.calls), (1, []))
        self.assertEqual(self.delete(), 2)
        self.assertEqual((self.left(self.own), self.left(self.ours)), (["CU2"], ["CU2"]))

    def test_an_own_cluster_that_cannot_be_used_fails_the_delete_and_ours_is_cleared(self):
        cases = {
            "sealed for another account": ({"endpoint": sealed("CU2")}, InvalidTag),
            "not a sealed value": ({"endpoint": sealed_keys.SEALED_PREFIX + "e30="}, sealed_keys.SealedValueError),
            "sealed without an address": ({"endpoint": sealed(endpoint="")}, vector_db.VectorDBUnusable),
            "sealed without a token": ({"endpoint": sealed(token=None)}, vector_db.VectorDBUnusable),
            "no token": ({"endpoint": "e"}, vector_db.VectorDBUnusable),
            "down": ({"endpoint": sealed()}, OSError),
        }
        for assigned in (False, True):
            for name, (fields, error) in cases.items():
                with self.subTest(name, assigned=assigned):
                    self.doCleanups()
                    self.setUp()
                    self.down = name == "down"
                    self.row(assigned=assigned, **fields)
                    for _ in range(2):
                        with self.assertRaises(error) as raised:
                            self.delete()
                        self.assertNotIsInstance(raised.exception, vector_db.VectorDBNotConfigured)
                        self.assertNotIn("CU1", str(raised.exception))
                    self.assertEqual(self.left(self.ours), ["CU2"] if assigned else ["CU1", "CU2"])
                    self.assertEqual(self.left(self.own), ["CU1", "CU2"])

    def test_an_own_cluster_alone_is_opened_at_once(self):
        self.row(endpoint=sealed())
        client, = vector_db.get_milvus_clients_for_delete("CU1")
        self.assertEqual((type(client), len(self.opened)), (retry.RetryingProxy, 1))
        self.down = True
        vector_db._milvus_cache.clear()
        with self.assertRaises(OSError):
            vector_db.get_milvus_clients_for_delete("CU1")

    def test_a_list_that_is_read_twice_still_has_every_cluster(self):
        self.row(endpoint=sealed(), assigned=True)
        clients = vector_db.get_milvus_clients_for_delete("CU1")
        self.assertFalse(all(vector_db.is_platform_client(client) for client in clients))
        self.assertEqual([len(client.list_collections()) for client in clients], [1, 1])

    def test_ours_alone(self):
        self.row(assigned=True)
        self.assertEqual(self.delete(), 1)
        self.assertEqual((self.left(self.ours), self.opened), (["CU2"], self.opened[:1]))

    def test_neither_is_the_only_nothing_to_delete(self):
        for fields in (None, {}, {"endpoint": ""}, {"token": "t"}):
            with self.subTest(fields=fields):
                self.config.clear()
                if fields is not None:
                    self.row(**fields)
                with self.assertRaises(vector_db.VectorDBNotConfigured):
                    vector_db.get_milvus_clients_for_delete("CU1")

    def test_ours_is_guarded_and_one_that_is_not_available_fails(self):
        self.row(endpoint=sealed(), assigned=True)
        ours, _ = vector_db.get_milvus_clients_for_delete("CU1")
        with self.assertRaises(vector_db.TenantIsolationError):
            ours.delete(collection_name="memory_voyage_4_large", filter='memory_key == "n"')
        self.config["CU1"]["platformClusterId"] = "SAKmissing0000009"
        with self.assertRaises(platform_vector_db.PlatformClusterUnavailable):
            vector_db.get_milvus_clients_for_delete("CU1")


if __name__ == "__main__":
    unittest.main()
