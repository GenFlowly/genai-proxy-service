"""A vendor key sealed on the device (UA-635) opens in graph.credentials: the
run's resolver reads it under its CustomerVendorApiKeys row, and /validate-key
checks a sealed key staged under `VENDOR#PENDING` by id, so the proxy never
sees the key. The RSA pair is made here and a fake KMS unwraps with it; no AWS
or vendor is reached.

Run with `python -m unittest tests.test_vendor_keys_sealed`.
"""
import base64
import json
import os
import unittest
from unittest.mock import MagicMock, patch

from cryptography.exceptions import InvalidTag
from cryptography.hazmat.primitives import hashes
from cryptography.hazmat.primitives.asymmetric import padding, rsa
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from encoding_library.utils import secrets_cache
from encoding_library.utils.sealed_keys import SEALED_PREFIX, SEALING_ALGORITHM, vendor_key_aad
from fastapi import FastAPI
from fastapi.testclient import TestClient

import graph.credentials as credentials
import routes.validate_key as validate_key_module

KEY_ID = "arn:aws:kms:us-east-1:000000000000:key/test-sealing"
OAEP = padding.OAEP(mgf=padding.MGF1(algorithm=hashes.SHA256()), algorithm=hashes.SHA256(), label=None)
PRIVATE_KEY = rsa.generate_private_key(public_exponent=65537, key_size=2048)


def _b64(data: bytes) -> str:
    return base64.b64encode(data).decode("ascii")


def seal(plaintext: str, customer_id: str, vendor: str) -> str:
    """The stored apiKey of a key sealed as an app seals it for the row."""
    aes_key, iv = os.urandom(32), os.urandom(12)
    sealed = {
        "v": 1,
        "keyId": KEY_ID,
        "wrappedKey": _b64(PRIVATE_KEY.public_key().encrypt(aes_key, OAEP)),
        "iv": _b64(iv),
        "ciphertext": _b64(AESGCM(aes_key).encrypt(iv, plaintext.encode("utf-8"), vendor_key_aad(customer_id, vendor))),
    }
    return SEALED_PREFIX + _b64(json.dumps(sealed, separators=(",", ":")).encode("utf-8"))


def fake_clients(stored_by_key: dict):
    """(ddb_resource, kms_client, calls) over raw stored apiKey values keyed by
    (customerId, aiVendor). The fake KMS unwraps only for the sealing key with
    RSAES_OAEP_SHA_256; a symmetric decrypt echoes its blob."""
    calls = []

    def get_item(Key, **_):
        value = stored_by_key.get((Key["customerId"], Key["aiVendor"]))
        return {} if value is None else {"Item": {"apiKey": value}}

    table = MagicMock()
    table.get_item.side_effect = get_item
    ddb = MagicMock()
    ddb.Table.return_value = table

    def decrypt(**kwargs):
        calls.append(kwargs)
        if "EncryptionAlgorithm" not in kwargs:
            return {"Plaintext": b"plain-" + kwargs["CiphertextBlob"]}
        assert kwargs["KeyId"] == KEY_ID and kwargs["EncryptionAlgorithm"] == SEALING_ALGORITHM, kwargs
        return {"Plaintext": PRIVATE_KEY.decrypt(kwargs["CiphertextBlob"], OAEP)}

    kms = MagicMock()
    kms.decrypt.side_effect = decrypt
    return ddb, kms, calls


@patch.dict(os.environ, {"SEALING_KMS_KEY_ID": KEY_ID})
class SealedVendorKeyResolverTests(unittest.TestCase):
    def setUp(self):
        secrets_cache.cache.clear()
        self.addCleanup(secrets_cache.cache.clear)

    def test_a_sealed_key_opens_under_its_row_for_the_runs_resolver(self):
        ddb, kms, calls = fake_clients({("CU1", "CLAUDE"): seal("sk-ant-sealed", "CU1", "CLAUDE")})

        resolver = credentials.CredentialResolver(dynamodb_resource=ddb, kms_client=kms)
        self.assertEqual({"anthropic_api_key": "sk-ant-sealed"}, resolver.credentials("CU1", "anthropic"))
        self.assertEqual({"anthropic_api_key": "sk-ant-sealed"},
                         credentials.CredentialResolver(dynamodb_resource=ddb, kms_client=kms).credentials("CU1", "anthropic"))

        self.assertEqual(1, len(calls))
        self.assertEqual(KEY_ID, calls[0]["KeyId"])

    def test_a_blob_copied_to_another_account_or_vendor_does_not_open(self):
        blob = seal("sk-sealed", "CU1", "OPENAI")
        for row, provider in [(("CU2", "OPENAI"), "openai"), (("CU1", "xai"), "xai")]:
            with self.subTest(row=row):
                ddb, kms, _ = fake_clients({row: blob})
                with self.assertRaises(InvalidTag):
                    credentials.CredentialResolver(dynamodb_resource=ddb, kms_client=kms).api_key(row[0], provider)

    def test_a_kms_ciphertext_still_decrypts_under_the_rows_context(self):
        ddb, kms, calls = fake_clients({("CU1", "OPENAI"): _b64(b"c1")})

        self.assertEqual("plain-c1", credentials.CredentialResolver(dynamodb_resource=ddb, kms_client=kms).api_key("CU1", "openai"))
        self.assertEqual({"customerId": "CU1", "vendor": "OPENAI"}, calls[0]["EncryptionContext"])

    def test_a_staged_sealed_key_opens_under_the_vendor_it_was_sealed_for(self):
        ddb, kms, _ = fake_clients({("CU1", "VOYAGE#PENDING"): seal("pa-sealed", "CU1", "VOYAGE")})
        with patch.object(credentials, "_shared_clients", return_value=(ddb, kms)):
            self.assertEqual("pa-sealed", credentials.stored_customer_key("CU1", "VOYAGE", staged=True))


@patch.dict(os.environ, {"SEALING_KMS_KEY_ID": KEY_ID})
class ValidateSealedKeyRouteTest(unittest.TestCase):
    """/validate-key on a sealed staging item: the key the vendor sees is the one the device sealed."""

    def setUp(self):
        secrets_cache.cache.clear()
        self.addCleanup(secrets_cache.cache.clear)
        self.checked = []

        async def check(api_key):
            self.checked.append(api_key)

        for patcher in (
            patch.dict(validate_key_module._CHECKERS, {"voyage": check}),
            patch.object(validate_key_module, "count"),
        ):
            patcher.start()
            self.addCleanup(patcher.stop)
        app = FastAPI()
        app.include_router(validate_key_module.router)
        self.client = TestClient(app)

    def test_a_sealed_staged_key_is_opened_here_and_checked(self):
        ddb, kms, calls = fake_clients({("CU1", "VOYAGE#PENDING"): seal("pa-sealed", "CU1", "VOYAGE")})
        with patch.object(credentials, "_shared_clients", return_value=(ddb, kms)):
            response = self.client.post("/validate-key", json={
                "provider": "voyage", "customer_id": "CU1", "stored_vendor": "VOYAGE", "staged": True,
            })

        self.assertEqual({"provider": "voyage", "valid": True, "error": None}, response.json())
        self.assertEqual(["pa-sealed"], self.checked)
        self.assertEqual(SEALING_ALGORITHM, calls[0]["EncryptionAlgorithm"])

    def test_a_staged_blob_sealed_for_another_account_is_a_refusal_not_a_vendor_call(self):
        ddb, kms, _ = fake_clients({("CU1", "VOYAGE#PENDING"): seal("pa-sealed", "CU2", "VOYAGE")})
        with patch.object(credentials, "_shared_clients", return_value=(ddb, kms)):
            with self.assertRaises(InvalidTag):
                self.client.post("/validate-key", json={
                    "provider": "voyage", "customer_id": "CU1", "stored_vendor": "VOYAGE", "staged": True,
                })
        self.assertEqual([], self.checked)


if __name__ == "__main__":
    unittest.main()
