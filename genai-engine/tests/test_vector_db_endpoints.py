"""
A customer's own vector-DB endpoint reaches the engine sealed or encrypted, so
the proxy can't check it; the engine refuses one that isn't a public https
address on port 443 or 19530 before encoding_library connects (F-20, UA-699).

Run with `python -m unittest tests.test_vector_db_endpoints`.
"""
import json
import socket
import unittest
from unittest.mock import patch

from encoding_library.utils import platform_vector_db, sealed_keys, vector_db

from graph import vector_db_endpoints
from graph.vector_db_endpoints import VectorDbConnectionIncomplete, VectorDbEndpointRefused, check_endpoint

SEALED = sealed_keys.SEALED_PREFIX + "e30="
CONNECTION = {"endpoint": "https://cluster.example.zillizcloud.com", "token": "t"}


def _resolves_to(*ips):
    infos = [(socket.AF_INET, socket.SOCK_STREAM, 6, "", (ip, 443)) for ip in ips]
    return patch.object(socket, "getaddrinfo", return_value=infos)


class CheckEndpointTests(unittest.TestCase):
    def test_refused_endpoints(self):
        with _resolves_to("93.184.216.34"):
            for endpoint in ("http://in03-x.api.gcp-us-west1.zillizcloud.com",
                             "http://retrieval-server.flycast:19530", "https://retrieval-server.flycast:19530",
                             "https://milvus.internal:19530", "https://nas.local:19530",
                             "https://in03-x.zillizcloud.com:8080", "grpc://in03-x.zillizcloud.com:19530",
                             "https://169.254.169.254", "https://10.0.0.5:19530", "https://[fdaa::3]:19530",
                             "", None, "https://:443", "https://x.zillizcloud.com:notaport"):
                with self.assertRaises(VectorDbEndpointRefused, msg=endpoint) as ctx:
                    check_endpoint(endpoint)
                self.assertEqual(ctx.exception.code, "VECTOR_DB_ENDPOINT_REFUSED")

    def test_a_name_resolving_to_a_private_address_is_refused(self):
        with _resolves_to("10.1.2.3"):
            with self.assertRaises(VectorDbEndpointRefused):
                check_endpoint("https://in03-x.api.gcp-us-west1.zillizcloud.com")

    def test_a_public_https_cluster_passes(self):
        with _resolves_to("34.120.1.1"):
            check_endpoint("https://in03-x.api.gcp-us-west1.zillizcloud.com")
            check_endpoint("https://in03-x.api.gcp-us-west1.zillizcloud.com:19530")
            check_endpoint("https://in03-x.api.gcp-us-west1.zillizcloud.com:443/")


class LibraryConnectPathTests(unittest.TestCase):
    """The check sits on the library's own-cluster connect path, so every caller
    of get_milvus_client / get_milvus_clients_for_delete gets it."""

    def setUp(self):
        self.previous = vector_db._own_client
        self.addCleanup(setattr, vector_db, "_own_client", self.previous)
        vector_db_endpoints.install()
        self.connected = []
        patcher = patch.object(vector_db, "_cached_milvus_client",
                               side_effect=lambda endpoint, token: self.connected.append(endpoint) or object())
        patcher.start()
        self.addCleanup(patcher.stop)

    def test_a_sealed_flycast_endpoint_is_refused_before_connecting(self):
        sealed = json.dumps({"endpoint": "http://genai-retrieval-server-production.flycast:19530", "token": "x"})
        document = json.loads(sealed)
        with patch.object(platform_vector_db, "cached_cluster", return_value=None), \
                patch.object(vector_db, "get_zilliz_credentials",
                             return_value=(document["endpoint"], document["token"])):
            with self.assertRaises(VectorDbEndpointRefused):
                vector_db.get_milvus_client("cust-1")
        self.assertEqual(self.connected, [])

    def test_the_delete_path_is_checked_too(self):
        item = {"endpoint": "enc", "token": "enc"}
        with patch.object(vector_db, "_config_item", return_value=item), \
                patch.object(vector_db, "_own_credentials", return_value=("https://10.0.0.9:19530", "x")), \
                patch.object(platform_vector_db, "deletable_cluster", return_value=None):
            with self.assertRaises(VectorDbEndpointRefused):
                vector_db.get_milvus_clients_for_delete("cust-1")
            with self.assertRaises(VectorDbEndpointRefused):
                vector_db_endpoints.clients_for_delete("cust-1")
        self.assertEqual(self.connected, [])

    def test_a_purge_still_reaches_the_platform_cluster_when_the_own_endpoint_is_refused(self):
        from types import SimpleNamespace

        item = {"endpoint": "enc", "token": "enc", vector_db.PLATFORM_CLUSTER_ATTRIBUTE: "pc-1"}
        cluster = SimpleNamespace(cluster_id="pc-1", endpoint="https://platform.example.zillizcloud.com", token="pt")
        with patch.object(vector_db, "_config_item", return_value=item), \
                patch.object(vector_db, "_own_credentials",
                             return_value=("http://genai-retrieval-server-production.flycast:19530", "x")), \
                patch.object(platform_vector_db, "deletable_cluster", return_value=cluster):
            clients = vector_db_endpoints.clients_for_delete("cust-1")
        self.assertEqual(len(clients), 1)
        self.assertTrue(vector_db.is_platform_client(clients[0]))
        self.assertEqual(self.connected, ["https://platform.example.zillizcloud.com:443"])

    def test_a_purge_reaches_a_connection_sealed_on_the_device(self):
        item = {"endpoint": SEALED, "vendor": "ZILLIZ"}
        with patch.object(vector_db, "_config_item", return_value=item), \
                patch.object(sealed_keys, "open_sealed", return_value=json.dumps(CONNECTION)) as opened, \
                patch.object(platform_vector_db, "deletable_cluster", return_value=None), \
                _resolves_to("8.8.8.8"):
            clients = vector_db_endpoints.clients_for_delete("cust-1")
        self.assertEqual(len(clients), 1)
        self.assertEqual(self.connected, [CONNECTION["endpoint"] + ":443"])
        self.assertEqual(opened.call_args.args[:2], (SEALED, sealed_keys.vector_db_aad("cust-1", "ZILLIZ")))

    def test_a_sealed_connection_that_does_not_open_fails_the_purge(self):
        with patch.object(vector_db, "_config_item", return_value={"endpoint": SEALED, "vendor": "ZILLIZ"}), \
                patch.object(sealed_keys, "open_sealed", side_effect=sealed_keys.SealedValueError("no")), \
                patch.object(platform_vector_db, "deletable_cluster", return_value=None):
            with self.assertRaises(sealed_keys.SealedValueError):
                vector_db_endpoints.clients_for_delete("cust-1")

    def test_a_connection_without_its_token_is_never_nothing_to_delete(self):
        with patch.object(vector_db, "_config_item", return_value={"endpoint": "enc", "vendor": "ZILLIZ"}), \
                patch.object(platform_vector_db, "deletable_cluster", return_value=None):
            with self.assertRaises(VectorDbConnectionIncomplete) as raised:
                vector_db_endpoints.clients_for_delete("cust-1")
        self.assertNotIsInstance(raised.exception, vector_db.VectorDBNotConfigured)
        self.assertEqual(self.connected, [])

    def test_a_customer_without_any_cluster_has_nothing_to_delete(self):
        with patch.object(vector_db, "_config_item", return_value={}), \
                patch.object(platform_vector_db, "deletable_cluster", return_value=None):
            with self.assertRaises(vector_db.VectorDBNotConfigured):
                vector_db_endpoints.clients_for_delete("cust-1")

    def test_the_notes_route_purges_through_it(self):
        from routes import notes

        self.assertIs(notes.get_milvus_clients_for_delete, vector_db_endpoints.clients_for_delete)

    def test_the_check_resolves_the_name_again_right_before_connecting(self):
        answers = iter([["34.120.1.1"], ["169.254.169.254"]])

        def getaddrinfo(host, port, *args, **kwargs):
            return [(socket.AF_INET, socket.SOCK_STREAM, 6, "", (ip, port)) for ip in next(answers)]

        with patch.object(platform_vector_db, "cached_cluster", return_value=None), \
                patch.object(vector_db, "get_zilliz_credentials",
                             return_value=("https://rebind.example.com", "tok")), \
                patch.object(socket, "getaddrinfo", side_effect=getaddrinfo):
            vector_db.get_milvus_client("cust-1")
            with self.assertRaises(VectorDbEndpointRefused):
                vector_db.get_milvus_client("cust-1")
        self.assertEqual(len(self.connected), 1)

    def test_a_public_cluster_still_connects(self):
        with patch.object(platform_vector_db, "cached_cluster", return_value=None), \
                patch.object(vector_db, "get_zilliz_credentials",
                             return_value=("https://in03-x.api.gcp-us-west1.zillizcloud.com", "tok")), \
                _resolves_to("34.120.1.1"):
            vector_db.get_milvus_client("cust-1")
        self.assertEqual(self.connected, ["https://in03-x.api.gcp-us-west1.zillizcloud.com:443"])

    def test_install_is_idempotent(self):
        wrapped = vector_db._own_client
        vector_db_endpoints.install()
        self.assertIs(vector_db._own_client, wrapped)

    def test_the_engines_accessors_install_it(self):
        from graph.nodes import retrieval

        vector_db._own_client = self.previous
        retrieval._vector_db()
        self.assertTrue(getattr(vector_db._own_client, "_endpoint_checked", False))


if __name__ == "__main__":
    unittest.main()
