"""Every route resolves the vendor key by id (UA-506): the platform key by
platform_key_id, else the customer's own key by customer_id, and a key the
request body carried only as the last resort, counted, until the proxy stops
sending one (UA-509). No AWS is reached: the resolvers are patched."""
import unittest
from unittest.mock import MagicMock, patch

import graph.credentials as credentials
from graph.credentials import resolve_api_key
from models import ExecuteAgentGraphRequest, RetrieveRequest
from routes.call_control import AttachCallRequest
from routes.model_metadata import VendorKey
from routes.probe_models import ProbeVendorCredentials
from routes.realtime_secret import RealtimeClientSecretRequest


class ResolveApiKeyTest(unittest.TestCase):
    def setUp(self):
        self.counted = patch.object(credentials, "count").start()
        self.addCleanup(patch.stopall)

    def counts(self):
        return [(c.args[0], c.kwargs.get("source")) for c in self.counted.call_args_list]

    def test_the_platform_key_comes_first(self):
        with patch.object(credentials, "platform_key_credentials", return_value={"openai_api_key": "sk-platform"}) as pk, \
                patch.object(credentials.CredentialResolver, "api_key") as own:
            key = resolve_api_key("openai", "cust-1", "K1", "sk-body", source="model_metadata")
        self.assertEqual(key, "sk-platform")
        pk.assert_called_once_with("K1", "openai", kind="LLM")
        own.assert_not_called()
        self.assertEqual(self.counts(), [("body_key_received_total", "model_metadata")])

    def test_then_the_customers_own_key(self):
        with patch.object(credentials, "_shared_clients", return_value=(MagicMock(), MagicMock())), \
                patch.object(credentials.CredentialResolver, "api_key", return_value="sk-own") as own:
            key = resolve_api_key("anthropic", "cust-1", None, None, source="voice_secret")
        self.assertEqual(key, "sk-own")
        own.assert_called_once_with("cust-1", "anthropic")
        self.assertEqual(self.counts(), [])

    def test_then_the_body_key_counted_as_used(self):
        with patch.object(credentials, "_shared_clients", return_value=(MagicMock(), MagicMock())), \
                patch.object(credentials.CredentialResolver, "api_key", return_value=None):
            key = resolve_api_key("openai", "cust-1", None, "sk-body", source="voice_call")
        self.assertEqual(key, "sk-body")
        self.assertEqual(self.counts(), [("body_key_received_total", "voice_call"), ("body_key_used_total", "voice_call")])

    def test_nothing_resolves_to_none(self):
        with patch.object(credentials, "_shared_clients", return_value=(MagicMock(), MagicMock())), \
                patch.object(credentials.CredentialResolver, "api_key", return_value=None):
            self.assertIsNone(resolve_api_key("openai", "cust-1", None, "", source="voice_secret"))
        self.assertIsNone(resolve_api_key("openai", None, None, None, source="voice_secret"))

    def test_an_embedding_key_comes_from_the_encoding_library(self):
        from encoding_library.utils import vendor_keys
        with patch.object(credentials, "platform_key_credentials", return_value={}) as pk, \
                patch.object(vendor_keys, "_get_decrypted_key", return_value="pa-own") as own:
            key = resolve_api_key("voyage", "cust-1", "K9", None, source="embedding_probe", kind="EMBEDDING")
        self.assertEqual(key, "pa-own")
        pk.assert_called_once_with("K9", "voyage", kind="EMBEDDING")
        own.assert_called_once_with("cust-1", "VOYAGE")

    def test_a_store_failure_falls_back_to_the_body_key_but_raises_without_one(self):
        with patch.object(credentials, "_shared_clients", return_value=(MagicMock(), MagicMock())), \
                patch.object(credentials.CredentialResolver, "api_key", side_effect=RuntimeError("ddb down")):
            self.assertEqual(resolve_api_key("openai", "cust-1", None, "sk-body", source="voice_secret"), "sk-body")
            with self.assertRaises(RuntimeError):
                resolve_api_key("openai", "cust-1", None, None, source="voice_secret")


class PlatformKeyKindTest(unittest.TestCase):
    def test_a_key_of_another_kind_is_not_used(self):
        row = {"kind": "EMBEDDING", "aiVendor": "openai", "status": "ACTIVE", "encryptedKey": "c"}
        with patch.object(credentials, "_platform_key_row", return_value=row), \
                patch.object(credentials, "_shared_clients", return_value=(MagicMock(), MagicMock())), \
                patch.object(credentials, "kms_decrypt", return_value="sk-emb"):
            self.assertEqual(credentials.platform_key_credentials("K1", "openai"), {})
            self.assertEqual(
                credentials.platform_key_credentials("K1", "openai", kind="EMBEDDING"), {"openai_api_key": "sk-emb"}
            )


class RequestContractTest(unittest.TestCase):
    """The body key is optional everywhere now; the ids are what the proxy sends."""

    def test_retrieve_and_agent_graph_requests_need_no_key(self):
        req = RetrieveRequest(customer_id="c", client="t", data_type="text", raw_data={"query_data": "hi"})
        self.assertEqual(req.llm_credentials, {})
        agent = ExecuteAgentGraphRequest(graph_id="g", customer_id="c", platform_key_id="K1")
        self.assertEqual((agent.llm_credentials, agent.platform_key_id), ({}, "K1"))

    def test_the_one_off_routes_take_the_ids(self):
        self.assertEqual(VendorKey(provider="openai", customer_id="c").api_key, "")
        self.assertEqual(ProbeVendorCredentials(provider="voyage", platform_key_id="K").customer_id, None)
        self.assertEqual(RealtimeClientSecretRequest(customer_id="c", model="m", instructions="i").api_key, "")
        self.assertEqual(AttachCallRequest(call_id="x", customer_id="c").platform_key_id, None)


if __name__ == "__main__":
    unittest.main()
