"""Every route resolves the vendor key by id (UA-506): the platform key by
platform_key_id, else the customer's own key by customer_id. A request never
brings a key: one that does is refused and counted (UA-509). No AWS is
reached: the resolvers are patched."""
import unittest
from unittest.mock import MagicMock, patch

import graph.credentials as credentials
from graph.credentials import body_key_refused, resolve_api_key
from models import ExecuteAgentGraphRequest, RetrieveRequest
from routes.call_control import AttachCallRequest
from routes.model_metadata import VendorKey
from routes.probe_models import ProbeVendorCredentials
from routes.realtime_secret import RealtimeClientSecretRequest


class ResolveApiKeyTest(unittest.TestCase):
    def test_the_platform_key_comes_first(self):
        with patch.object(credentials, "platform_key_credentials", return_value={"openai_api_key": "sk-platform"}) as pk, \
                patch.object(credentials.CredentialResolver, "api_key") as own:
            key = resolve_api_key("openai", "cust-1", "K1")
        self.assertEqual(key, "sk-platform")
        pk.assert_called_once_with("K1", "openai", kind="LLM")
        own.assert_not_called()

    def test_then_the_customers_own_key(self):
        with patch.object(credentials, "_shared_clients", return_value=(MagicMock(), MagicMock())), \
                patch.object(credentials.CredentialResolver, "api_key", return_value="sk-own") as own:
            key = resolve_api_key("anthropic", "cust-1", None)
        self.assertEqual(key, "sk-own")
        own.assert_called_once_with("cust-1", "anthropic")

    def test_nothing_resolves_to_none(self):
        with patch.object(credentials, "_shared_clients", return_value=(MagicMock(), MagicMock())), \
                patch.object(credentials.CredentialResolver, "api_key", return_value=None):
            self.assertIsNone(resolve_api_key("openai", "cust-1", None))
        self.assertIsNone(resolve_api_key("openai", None, None))

    def test_an_embedding_key_comes_from_the_encoding_library(self):
        from encoding_library.utils import vendor_keys
        with patch.object(credentials, "platform_key_credentials", return_value={}) as pk, \
                patch.object(vendor_keys, "_get_decrypted_key", return_value="pa-own") as own:
            key = resolve_api_key("voyage", "cust-1", "K9", kind="EMBEDDING")
        self.assertEqual(key, "pa-own")
        pk.assert_called_once_with("K9", "voyage", kind="EMBEDDING")
        own.assert_called_once_with("cust-1", "VOYAGE")

    def test_a_store_failure_raises(self):
        with patch.object(credentials, "_shared_clients", return_value=(MagicMock(), MagicMock())), \
                patch.object(credentials.CredentialResolver, "api_key", side_effect=RuntimeError("ddb down")):
            with self.assertRaises(RuntimeError):
                resolve_api_key("openai", "cust-1", None)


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


class BodyKeyRefusedTest(unittest.TestCase):
    def setUp(self):
        self.counted = patch.object(credentials, "count").start()
        self.addCleanup(patch.stopall)

    def test_a_key_or_a_credentials_map_is_refused_and_counted(self):
        self.assertTrue(body_key_refused("sk-body", source="voice_call", vendor="openai"))
        self.assertTrue(body_key_refused({"openai_api_key": "sk-body"}, source="retrieve", vendor="openai"))
        self.assertEqual(
            [(c.args[0], c.kwargs) for c in self.counted.call_args_list],
            [("body_key_refused_total", {"source": "voice_call", "vendor": "openai"}),
             ("body_key_refused_total", {"source": "retrieve", "vendor": "openai"})],
        )

    def test_no_key_is_no_refusal(self):
        for sent in ("", None, {}):
            self.assertFalse(body_key_refused(sent, source="retrieve", vendor="openai"))
        self.counted.assert_not_called()


class RequestContractTest(unittest.TestCase):
    """The ids are what the proxy sends; no request needs a key."""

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
