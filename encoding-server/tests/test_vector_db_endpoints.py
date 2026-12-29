"""
A customer's own vector-DB endpoint reaches a Lambda sealed or encrypted, so the
proxy can't check it; the Lambdas refuse one that isn't a public https address
on port 443 or 19530 before encoding_library connects (F-20, UA-699).

Run with `python -m unittest tests.test_vector_db_endpoints`.
"""
import importlib
import socket
import unittest
from unittest.mock import patch

from encoding_library.utils import platform_vector_db, vector_db

from services import vector_db_endpoints
from services.vector_db_endpoints import VectorDbEndpointRefused, check_endpoint


def _resolves_to(*ips):
    infos = [(socket.AF_INET, socket.SOCK_STREAM, 6, "", (ip, 443)) for ip in ips]
    return patch.object(socket, "getaddrinfo", return_value=infos)


class CheckEndpointTests(unittest.TestCase):
    def test_refused_endpoints(self):
        with _resolves_to("34.120.1.1"):
            for endpoint in ("http://x:19530", "http://in03-x.zillizcloud.com", "https://x:19530",
                             "https://app.flycast:19530", "https://milvus.internal", "https://nas.local:19530",
                             "https://in03-x.zillizcloud.com:8080", "https://169.254.169.254",
                             "https://10.0.0.5:19530", "https://100.100.100.200", "https://[fdaa::3]:19530",
                             "https://[::ffff:a9fe:a9fe]", "", None):
                with self.assertRaises(VectorDbEndpointRefused, msg=endpoint) as ctx:
                    check_endpoint(endpoint)
                self.assertEqual(ctx.exception.code, "VECTOR_DB_ENDPOINT_REFUSED")

    def test_a_name_resolving_to_a_private_address_is_refused(self):
        with _resolves_to("10.1.2.3"):
            with self.assertRaises(VectorDbEndpointRefused):
                check_endpoint("https://in03-x.api.gcp-us-west1.zillizcloud.com")

    def test_a_name_that_does_not_resolve_is_refused_and_no_item_is_blamed(self):
        with patch.object(socket, "getaddrinfo", side_effect=socket.gaierror(socket.EAI_NONAME, "not known")):
            with self.assertRaises(VectorDbEndpointRefused) as ctx:
                check_endpoint("https://in03-x.api.gcp-us-west1.zillizcloud.com")
        # What encoding_library takes for the item's own fault.
        self.assertNotIsInstance(ctx.exception, (ValueError, TypeError, LookupError, ArithmeticError))

    def test_a_public_https_cluster_passes(self):
        with _resolves_to("34.120.1.1"):
            check_endpoint("https://in03-x.api.gcp-us-west1.zillizcloud.com")
            check_endpoint("https://in03-x.api.gcp-us-west1.zillizcloud.com:19530")


class LibraryConnectPathTests(unittest.TestCase):
    def setUp(self):
        self.previous = vector_db._own_client
        self.addCleanup(setattr, vector_db, "_own_client", self.previous)
        vector_db_endpoints.install()
        self.connected = []
        patcher = patch.object(vector_db, "_cached_milvus_client",
                               side_effect=lambda endpoint, token: self.connected.append(endpoint) or object())
        patcher.start()
        self.addCleanup(patcher.stop)

    def test_a_device_sealed_plain_http_endpoint_is_refused_before_connecting(self):
        with patch.object(platform_vector_db, "cached_cluster", return_value=None), \
                patch.object(vector_db, "get_zilliz_credentials", return_value=("http://x:19530", "t")):
            with self.assertRaises(VectorDbEndpointRefused), \
                    self.assertLogs(vector_db_endpoints.logger, "WARNING") as logs:
                vector_db.get_milvus_client("cust-1")
            self.assertNotIn("cust-1", "".join(logs.output))
            with self.assertRaises(VectorDbEndpointRefused):
                vector_db.get_milvus_client("cust-1", record_usage=False, assign=False)
        self.assertEqual(self.connected, [])

    def test_a_public_cluster_still_connects(self):
        with patch.object(platform_vector_db, "cached_cluster", return_value=None), \
                patch.object(vector_db, "get_zilliz_credentials",
                             return_value=("https://in03-x.api.gcp-us-west1.zillizcloud.com", "t")), \
                _resolves_to("34.120.1.1"):
            vector_db.get_milvus_client("cust-1")
        self.assertEqual(self.connected, ["https://in03-x.api.gcp-us-west1.zillizcloud.com:443"])


class HandlersInstallItTests(unittest.TestCase):
    def test_every_lambda_that_connects_installs_the_check_at_import(self):
        def plain(customer_id, endpoint, token, *args, **kwargs):
            return None

        original = vector_db._own_client
        self.addCleanup(setattr, vector_db, "_own_client", original)
        for module in ("handlers.store_embeddings_lambda", "handlers.create_and_store_lambda",
                       "handlers.create_collections_lambda", "handlers.zilliz_heartbeat_lambda"):
            vector_db._own_client = plain
            importlib.reload(importlib.import_module(module))
            self.assertTrue(getattr(vector_db._own_client, "_endpoint_checked", False), module)


if __name__ == "__main__":
    unittest.main()
