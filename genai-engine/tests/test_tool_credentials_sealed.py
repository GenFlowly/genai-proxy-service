"""
Keys sealed on the device (P-UA-41, sealed key v1) open in graph.tool_credentials.

The AES-GCM part of the shared cross-language vector (tests/fixtures/sealing)
seals here as it does in every app. RSA-OAEP wrapping is randomized, so the
RSA key pair is made in the test and a fake KMS unwraps with it, checking it
is asked for the sealing key with RSAES_OAEP_SHA_256. The invariant under test:
a sealed value opens only under the row it was sealed for.

Run with `python -m unittest tests.test_tool_credentials_sealed`.
"""
import base64
import json
import os
import pathlib
import unittest
from unittest.mock import MagicMock, patch

from cryptography.exceptions import InvalidTag
from cryptography.hazmat.primitives import hashes
from cryptography.hazmat.primitives.asymmetric import padding, rsa
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from encoding_library.utils import secrets_cache

from graph.tool_credentials import (
    SEALED_PREFIX,
    SealedCredentialError,
    ToolCredentialResolver,
    sealed_aad,
)

VECTOR = json.loads(
    (pathlib.Path(__file__).parent / "fixtures" / "sealing" / "sealing-v1-aes-vector.json").read_text()
)
KEY_ID = "arn:aws:kms:us-east-1:000000000000:key/test-sealing"
OAEP = padding.OAEP(mgf=padding.MGF1(algorithm=hashes.SHA256()), algorithm=hashes.SHA256(), label=None)
PRIVATE_KEY = rsa.generate_private_key(public_exponent=65537, key_size=4096)


def _b64(data: bytes) -> str:
    return base64.b64encode(data).decode("ascii")


def _seal(plaintext: str, customer_id: str, tool_type: str, aes_key: bytes = None, iv: bytes = None) -> str:
    """The stored value of a key sealed as an app seals it."""
    aes_key = aes_key or base64.b64decode(VECTOR["aesKey"])
    iv = iv or base64.b64decode(VECTOR["iv"])
    ciphertext = AESGCM(aes_key).encrypt(iv, plaintext.encode("utf-8"), sealed_aad(customer_id, tool_type))
    sealed = {
        "v": 1,
        "keyId": KEY_ID,
        "wrappedKey": _b64(PRIVATE_KEY.public_key().encrypt(aes_key, OAEP)),
        "iv": _b64(iv),
        "ciphertext": _b64(ciphertext),
    }
    return SEALED_PREFIX + _b64(json.dumps(sealed, separators=(",", ":")).encode("utf-8"))


def _fake_clients(stored_by_key: dict):
    """(ddb_resource, kms_client, calls) over raw stored `credentials` values
    keyed by (customerId, toolType). The fake KMS unwraps with the test's RSA
    key, only for the sealing key and RSAES_OAEP_SHA_256."""
    calls = []

    def get_item(Key):
        value = stored_by_key.get((Key["customerId"], Key["toolType"]))
        return {} if value is None else {"Item": {"credentials": value, "authType": "api_key"}}

    table = MagicMock()
    table.get_item.side_effect = get_item
    ddb = MagicMock()
    ddb.Table.return_value = table

    def decrypt(**kwargs):
        calls.append(kwargs)
        if "EncryptionAlgorithm" not in kwargs:
            return {"Plaintext": kwargs["CiphertextBlob"]}
        assert kwargs["KeyId"] == KEY_ID and kwargs["EncryptionAlgorithm"] == "RSAES_OAEP_SHA_256", kwargs
        return {"Plaintext": PRIVATE_KEY.decrypt(kwargs["CiphertextBlob"], OAEP)}

    kms = MagicMock()
    kms.decrypt.side_effect = decrypt
    return ddb, kms, calls


@patch.dict(os.environ, {"SEALING_KMS_KEY_ID": KEY_ID})
class SealedToolCredentialTests(unittest.TestCase):
    customer = VECTOR["customerId"]
    tool = VECTOR["toolType"]

    def setUp(self):
        secrets_cache.cache.clear()
        self.addCleanup(secrets_cache.cache.clear)

    def test_the_shared_vector_seals_to_its_ciphertext(self):
        self.assertEqual(VECTOR["aad"].encode("utf-8"), sealed_aad(self.customer, self.tool))
        ciphertext = AESGCM(base64.b64decode(VECTOR["aesKey"])).encrypt(
            base64.b64decode(VECTOR["iv"]), VECTOR["plaintext"].encode("utf-8"), sealed_aad(self.customer, self.tool)
        )
        self.assertEqual(VECTOR["ciphertext"], _b64(ciphertext))

    def test_a_sealed_value_opens_with_the_sealing_key_under_its_row(self):
        ddb, kms, calls = _fake_clients({(self.customer, self.tool): _seal(VECTOR["plaintext"], self.customer, self.tool)})

        values = ToolCredentialResolver(dynamodb_resource=ddb, kms_client=kms).credentials(self.customer, self.tool).values_for("https://api.example.com", {})

        self.assertEqual({"token": "test-token-not-real-123"}, values)
        self.assertEqual(1, len(calls))
        self.assertEqual(KEY_ID, calls[0]["KeyId"])
        self.assertEqual("RSAES_OAEP_SHA_256", calls[0]["EncryptionAlgorithm"])

    def test_a_blob_copied_to_another_customer_or_tool_does_not_open(self):
        blob = _seal(VECTOR["plaintext"], self.customer, self.tool)
        for row in [("CU_OTHER_0002", self.tool), (self.customer, "GITHUB")]:
            with self.subTest(row=row):
                ddb, kms, _ = _fake_clients({row: blob})
                with self.assertRaises(InvalidTag):
                    ToolCredentialResolver(dynamodb_resource=ddb, kms_client=kms).credentials(*row).values_for("https://api.example.com", {})

    def test_a_blob_opened_for_its_row_is_not_served_to_another_row_from_the_cache(self):
        blob = _seal(VECTOR["plaintext"], self.customer, self.tool)
        ddb, kms, _ = _fake_clients({(self.customer, self.tool): blob, ("CU_OTHER_0002", self.tool): blob})
        ToolCredentialResolver(dynamodb_resource=ddb, kms_client=kms).credentials(self.customer, self.tool).values_for("https://api.example.com", {})

        with self.assertRaises(InvalidTag):
            ToolCredentialResolver(dynamodb_resource=ddb, kms_client=kms).credentials("CU_OTHER_0002", self.tool).values_for("https://api.example.com", {})

    def test_a_second_run_reads_the_opened_key_from_the_cache(self):
        ddb, kms, calls = _fake_clients({(self.customer, self.tool): _seal(VECTOR["plaintext"], self.customer, self.tool)})

        for _ in range(2):
            ToolCredentialResolver(dynamodb_resource=ddb, kms_client=kms).credentials(self.customer, self.tool).values_for("https://api.example.com", {})

        self.assertEqual(1, len(calls))

    def test_a_tampered_ciphertext_does_not_open(self):
        stored = _seal(VECTOR["plaintext"], self.customer, self.tool)
        sealed = json.loads(base64.b64decode(stored[len(SEALED_PREFIX):]))
        raw = bytearray(base64.b64decode(sealed["ciphertext"]))
        raw[0] ^= 1
        sealed["ciphertext"] = _b64(bytes(raw))
        tampered = SEALED_PREFIX + _b64(json.dumps(sealed).encode("utf-8"))
        ddb, kms, _ = _fake_clients({(self.customer, self.tool): tampered})

        with self.assertRaises(InvalidTag):
            ToolCredentialResolver(dynamodb_resource=ddb, kms_client=kms).credentials(self.customer, self.tool).values_for("https://api.example.com", {})

    def test_a_value_that_is_not_sealed_key_v1_is_refused_before_kms(self):
        good = json.loads(base64.b64decode(_seal("{}", self.customer, self.tool)[len(SEALED_PREFIX):]))
        for stored in [
            SEALED_PREFIX + "not base64!",
            SEALED_PREFIX + _b64(b"[1, 2]"),
            SEALED_PREFIX + _b64(json.dumps({**good, "v": 2}).encode("utf-8")),
            SEALED_PREFIX + _b64(json.dumps({k: v for k, v in good.items() if k != "iv"}).encode("utf-8")),
        ]:
            with self.subTest(stored=stored[:40]):
                ddb, kms, calls = _fake_clients({(self.customer, self.tool): stored})
                with self.assertRaises(SealedCredentialError):
                    ToolCredentialResolver(dynamodb_resource=ddb, kms_client=kms).credentials(self.customer, self.tool).values_for("https://api.example.com", {})
                self.assertEqual([], calls)

    def test_without_a_sealing_key_id_a_sealed_value_is_not_opened(self):
        ddb, kms, calls = _fake_clients({(self.customer, self.tool): _seal("{}", self.customer, self.tool)})

        with patch.dict(os.environ, {"SEALING_KMS_KEY_ID": ""}):
            with self.assertRaises(SealedCredentialError):
                ToolCredentialResolver(dynamodb_resource=ddb, kms_client=kms).credentials(self.customer, self.tool).values_for("https://api.example.com", {})
        self.assertEqual([], calls)

    def test_a_legacy_row_keeps_the_symmetric_decrypt(self):
        legacy = _b64(json.dumps({"api_key": "tvly-abc"}).encode("utf-8"))
        ddb, kms, calls = _fake_clients({(self.customer, "WEB_SEARCH"): legacy})

        values = ToolCredentialResolver(dynamodb_resource=ddb, kms_client=kms).credentials(self.customer, "WEB_SEARCH").values_for("https://api.tavily.com/search", {})

        self.assertEqual({"api_key": "tvly-abc"}, values)
        self.assertEqual([{"CiphertextBlob": base64.b64decode(legacy)}], calls)


if __name__ == "__main__":
    unittest.main()
