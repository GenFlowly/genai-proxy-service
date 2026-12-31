"""
Unit tests for graph.credentials.CredentialResolver (stdlib unittest + mock — no
new deps, runnable with `python -m unittest tests.test_credentials`).

The retrieval-server has no pytest harness today; these mock boto3 DynamoDB + KMS
so the resolver's logic (vendor-key mapping, base64+KMS decrypt, dict shape,
per-run snapshot, the process-wide secrets cache under it, missing-key
handling) is verified without any live AWS.
"""
import base64
import unittest
from unittest.mock import MagicMock, patch

from encoding_library.utils import secrets_cache

import graph.credentials as credentials
from graph.credentials import CredentialResolver, credentials_for, stored_vendor_key


def _fake_clients(stored_plaintext_by_key: dict[tuple[str, str], str]):
    """Build (ddb_resource, kms_client) mocks backed by an in-memory store keyed
    by (customerId, aiVendor) → plaintext api key. The stored ciphertext is just
    base64(plaintext) and the fake KMS reverses that, so we exercise the real
    base64 + decrypt call shape without real crypto."""
    table = MagicMock()

    def get_item(Key):
        pt = stored_plaintext_by_key.get((Key["customerId"], Key["aiVendor"]))
        if pt is None:
            return {}
        return {"Item": {"apiKey": base64.b64encode(pt.encode()).decode()}}

    table.get_item.side_effect = get_item
    ddb = MagicMock()
    ddb.Table.return_value = table

    kms = MagicMock()
    kms.decrypt.side_effect = lambda CiphertextBlob, EncryptionContext=None: {"Plaintext": CiphertextBlob}  # b64decode already reversed it
    return ddb, kms, table


class StoredVendorKeyTest(unittest.TestCase):
    def test_legacy_providers_map_to_uppercase_names(self):
        self.assertEqual(stored_vendor_key("openai"), "OPENAI")
        self.assertEqual(stored_vendor_key("anthropic"), "CLAUDE")
        self.assertEqual(stored_vendor_key("gemini"), "GEMINI")

    def test_mapping_is_case_insensitive_on_input(self):
        self.assertEqual(stored_vendor_key("Anthropic"), "CLAUDE")
        self.assertEqual(stored_vendor_key("OpenAI"), "OPENAI")

    def test_byok_providers_pass_through_lowercased(self):
        self.assertEqual(stored_vendor_key("groq"), "groq")
        self.assertEqual(stored_vendor_key("together_ai"), "together_ai")
        self.assertEqual(stored_vendor_key("XAI"), "xai")


class CredentialResolverTest(unittest.TestCase):
    def setUp(self):
        secrets_cache.cache.clear()
        self.addCleanup(secrets_cache.cache.clear)

    def test_resolves_anthropic_key_and_shape(self):
        ddb, kms, table = _fake_clients({("cust-1", "CLAUDE"): "sk-ant-real"})
        r = CredentialResolver(dynamodb_resource=ddb, kms_client=kms)

        creds = r.credentials("cust-1", "anthropic")

        self.assertEqual(creds, {"anthropic_api_key": "sk-ant-real"})
        # queried the right item (SK mapped anthropic -> CLAUDE)
        table.get_item.assert_called_once_with(Key={"customerId": "cust-1", "aiVendor": "CLAUDE"})
        # KMS got the base64-decoded ciphertext, not the raw stored string
        (_, kwargs) = kms.decrypt.call_args
        self.assertEqual(kwargs["CiphertextBlob"], b"sk-ant-real")
        # read under its row's EncryptionContext (UA-510)
        self.assertEqual(kwargs["EncryptionContext"], {"customerId": "cust-1", "vendor": "CLAUDE"})

    def test_byok_provider_uses_lowercase_sk_and_key(self):
        ddb, kms, table = _fake_clients({("cust-1", "groq"): "gsk-real"})
        r = CredentialResolver(dynamodb_resource=ddb, kms_client=kms)

        creds = r.credentials("cust-1", "groq")

        self.assertEqual(creds, {"groq_api_key": "gsk-real"})
        table.get_item.assert_called_once_with(Key={"customerId": "cust-1", "aiVendor": "groq"})

    def test_a_key_held_for_its_accounts_deletion_is_none(self):
        from encoding_library.utils import vendor_keys

        self.assertEqual(vendor_keys.HELD_FOR_DELETION, credentials.HELD_FOR_DELETION)
        ddb, kms, table = _fake_clients({})
        row = {"apiKey": base64.b64encode(b"sk-oai").decode(), credentials.HELD_FOR_DELETION: True}
        table.get_item.side_effect = lambda Key, ConsistentRead=False: {"Item": row}

        self.assertIsNone(CredentialResolver(dynamodb_resource=ddb, kms_client=kms).api_key("cust-1", "openai"))
        with patch.object(credentials, "_shared_clients", return_value=(ddb, kms)):
            self.assertIsNone(credentials.stored_customer_key("cust-1", "OPENAI"))
            kms.decrypt.assert_not_called()
            del row[credentials.HELD_FOR_DELETION]
            self.assertEqual("sk-oai", credentials.stored_customer_key("cust-1", "OPENAI"))

    def test_missing_key_returns_empty_dict(self):
        ddb, kms, _ = _fake_clients({})  # nothing stored
        r = CredentialResolver(dynamodb_resource=ddb, kms_client=kms)

        self.assertEqual(r.credentials("cust-1", "openai"), {})
        self.assertIsNone(r.api_key("cust-1", "openai"))
        kms.decrypt.assert_not_called()

    def test_per_run_cache_hits_ddb_once_across_nodes(self):
        ddb, kms, table = _fake_clients({("cust-1", "OPENAI"): "sk-oai"})
        r = CredentialResolver(dynamodb_resource=ddb, kms_client=kms)

        # Simulate many nodes in one run asking for the same provider
        for _ in range(5):
            self.assertEqual(r.api_key("cust-1", "openai"), "sk-oai")

        self.assertEqual(table.get_item.call_count, 1)
        self.assertEqual(kms.decrypt.call_count, 1)

    def test_cache_is_per_resolver_instance(self):
        store = {("cust-1", "OPENAI"): "sk-oai"}
        ddb, kms, table = _fake_clients(store)

        CredentialResolver(dynamodb_resource=ddb, kms_client=kms).api_key("cust-1", "openai")
        CredentialResolver(dynamodb_resource=ddb, kms_client=kms).api_key("cust-1", "openai")

        # A fresh resolver (a new run) does its own round-trip — cache doesn't leak across runs
        self.assertEqual(table.get_item.call_count, 2)

    def test_missing_key_is_cached_too(self):
        ddb, kms, table = _fake_clients({})
        r = CredentialResolver(dynamodb_resource=ddb, kms_client=kms)

        r.api_key("cust-1", "openai")
        r.api_key("cust-1", "openai")

        self.assertEqual(table.get_item.call_count, 1)

    def test_a_new_run_reads_ddb_but_not_kms_for_an_unchanged_key(self):
        ddb, kms, table = _fake_clients({("cust-1", "OPENAI"): "sk-oai"})

        for _ in range(3):
            self.assertEqual(
                CredentialResolver(dynamodb_resource=ddb, kms_client=kms).api_key("cust-1", "openai"),
                "sk-oai",
            )

        self.assertEqual(table.get_item.call_count, 3)
        self.assertEqual(kms.decrypt.call_count, 1)

    def test_rotation_reaches_the_next_run_not_the_running_one(self):
        store = {("cust-1", "OPENAI"): "sk-old"}
        ddb, kms, _ = _fake_clients(store)
        running = CredentialResolver(dynamodb_resource=ddb, kms_client=kms)
        self.assertEqual(running.api_key("cust-1", "openai"), "sk-old")

        store[("cust-1", "OPENAI")] = "sk-new"

        self.assertEqual(running.api_key("cust-1", "openai"), "sk-old")
        self.assertEqual(
            CredentialResolver(dynamodb_resource=ddb, kms_client=kms).api_key("cust-1", "openai"), "sk-new"
        )
        self.assertEqual(kms.decrypt.call_count, 2)

    def test_decrypt_failure_raises_and_is_retried_by_the_next_run(self):
        ddb, kms, _ = _fake_clients({("cust-1", "OPENAI"): "sk-oai"})
        kms.decrypt.side_effect = [RuntimeError("kms denied"), {"Plaintext": b"sk-oai"}]

        with self.assertRaises(RuntimeError):
            CredentialResolver(dynamodb_resource=ddb, kms_client=kms).api_key("cust-1", "openai")
        self.assertEqual(
            CredentialResolver(dynamodb_resource=ddb, kms_client=kms).api_key("cust-1", "openai"), "sk-oai"
        )


class CredentialsForTest(unittest.TestCase):
    """credentials_for(state): the accessor the graph nodes call. The key is
    resolved by id on every path (UA-506), and a key in the state is never
    read (UA-509)."""

    def test_the_stored_key_by_customer_id(self):
        state = {"customer_id": "cust-1", "llm_provider": "anthropic"}
        with patch.object(credentials, "resolve_credentials", return_value={"anthropic_api_key": "sk-stored"}) as m:
            out = credentials_for(state)
        self.assertEqual(out, {"anthropic_api_key": "sk-stored"})
        m.assert_called_once_with("cust-1", "anthropic")

    def test_the_platform_key_by_id_comes_first(self):
        state = {"customer_id": "cust-1", "platform_key_id": "K1", "llm_provider": "openai"}
        with patch.object(credentials, "platform_key_credentials", return_value={"openai_api_key": "sk-platform"}) as pk, \
                patch.object(credentials, "resolve_credentials") as m:
            out = credentials_for(state)
        self.assertEqual(out, {"openai_api_key": "sk-platform"})
        pk.assert_called_once_with("K1", "openai")
        m.assert_not_called()

    def test_a_key_left_in_the_state_is_never_used(self):
        state = {"llm_credentials": {"openai_api_key": "sk-in-state"}, "customer_id": "cust-1", "llm_provider": "openai"}
        with patch.object(credentials, "resolve_credentials", return_value={}):
            self.assertEqual(credentials_for(state), {})
        with patch.object(credentials, "resolve_credentials", side_effect=RuntimeError("ddb down")):
            with self.assertRaises(RuntimeError):
                credentials_for(state)


if __name__ == "__main__":
    unittest.main()
