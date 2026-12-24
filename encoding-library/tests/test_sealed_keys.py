"""Keys sealed on the device (UA-635) open in the library's readers: a vendor
key under its CustomerVendorApiKeys row, a vector DB connection under its
CustomerVectorDBConfig row. RSA-OAEP wrapping is randomized, so the key pair
is made here and a fake KMS unwraps with it. Plain unittest so it runs under
pytest (this library's CI) and `python -m unittest` alike."""
import base64
import json
import os
import unittest
from unittest.mock import patch

from cryptography.exceptions import InvalidTag
from cryptography.hazmat.primitives import hashes
from cryptography.hazmat.primitives.asymmetric import padding, rsa
from cryptography.hazmat.primitives.ciphers.aead import AESGCM

from encoding_library.utils import sealed_keys, secrets_cache, vector_db, vendor_keys

KEY_ID = "arn:aws:kms:us-east-1:000000000000:key/test-sealing"
OAEP = padding.OAEP(mgf=padding.MGF1(algorithm=hashes.SHA256()), algorithm=hashes.SHA256(), label=None)
PRIVATE_KEY = rsa.generate_private_key(public_exponent=65537, key_size=2048)


def _b64(data: bytes) -> str:
    return base64.b64encode(data).decode("ascii")


def seal(plaintext: str, aad: bytes) -> str:
    """The stored value of a key sealed as an app seals it."""
    aes_key = os.urandom(32)
    iv = os.urandom(12)
    sealed = {
        "v": 1,
        "keyId": KEY_ID,
        "wrappedKey": _b64(PRIVATE_KEY.public_key().encrypt(aes_key, OAEP)),
        "iv": _b64(iv),
        "ciphertext": _b64(AESGCM(aes_key).encrypt(iv, plaintext.encode("utf-8"), aad)),
    }
    return sealed_keys.SEALED_PREFIX + _b64(json.dumps(sealed, separators=(",", ":")).encode("utf-8"))


class FakeKMS:
    """Unwraps with the test's RSA key for the sealing key; a symmetric decrypt echoes its blob."""

    def __init__(self):
        self.calls = []

    def decrypt(self, **kwargs):
        self.calls.append(kwargs)
        if "EncryptionAlgorithm" not in kwargs:
            return {"Plaintext": b"decrypted:" + kwargs["CiphertextBlob"]}
        assert kwargs["KeyId"] == KEY_ID and kwargs["EncryptionAlgorithm"] == sealed_keys.SEALING_ALGORITHM, kwargs
        return {"Plaintext": PRIVATE_KEY.decrypt(kwargs["CiphertextBlob"], OAEP)}


class FakeTable:
    def __init__(self, items):
        self.items = items

    def get_item(self, Key, **_):
        item = self.items.get((Key["customerId"], Key["aiVendor"]))
        return {"Item": item} if item else {}


class FakeDynamo:
    def __init__(self, table):
        self.table = table

    def Table(self, name):
        return self.table


@patch.dict(os.environ, {"SEALING_KMS_KEY_ID": KEY_ID})
class SealedVendorKeyTests(unittest.TestCase):
    def setUp(self):
        secrets_cache.cache.clear()
        self.addCleanup(secrets_cache.cache.clear)
        self.kms = FakeKMS()

    def _install(self, items):
        patcher = patch.object(vendor_keys, "_clients", return_value=(FakeDynamo(FakeTable(items)), self.kms))
        patcher.start()
        self.addCleanup(patcher.stop)

    def test_the_aad_names_the_account_and_the_stored_vendor_without_a_staging_suffix(self):
        self.assertEqual(b"gfy-vendor-key:v1\nCU1\nOPENAI", sealed_keys.vendor_key_aad("CU1", "OPENAI"))
        self.assertEqual(sealed_keys.vendor_key_aad("CU1", "VOYAGE"), sealed_keys.vendor_key_aad("CU1", "VOYAGE#PENDING"))
        self.assertEqual(b"gfy-vectordb:v1\nCU1\nZilliz", sealed_keys.vector_db_aad("CU1", "Zilliz"))

    def test_a_sealed_embedding_key_opens_under_its_row_and_is_cached(self):
        self._install({("CU1", "OPENAI"): {"apiKey": seal("sk-sealed", sealed_keys.vendor_key_aad("CU1", "OPENAI"))}})

        self.assertEqual("sk-sealed", vendor_keys.get_customer_embedding_key("CU1", "openai"))
        self.assertEqual("sk-sealed", vendor_keys.get_customer_embedding_key("CU1", "openai"))

        self.assertEqual(1, len(self.kms.calls))
        self.assertEqual(KEY_ID, self.kms.calls[0]["KeyId"])

    def test_a_blob_copied_to_another_account_or_vendor_does_not_open(self):
        blob = seal("sk-sealed", sealed_keys.vendor_key_aad("CU1", "OPENAI"))
        for row in [("CU2", "OPENAI"), ("CU1", "VOYAGE")]:
            with self.subTest(row=row):
                self._install({row: {"apiKey": blob}})
                with self.assertRaises(InvalidTag):
                    vendor_keys._get_decrypted_key(*row)

    def test_a_blob_opened_for_its_row_is_not_served_to_another_row_from_the_cache(self):
        blob = seal("sk-sealed", sealed_keys.vendor_key_aad("CU1", "OPENAI"))
        self._install({("CU1", "OPENAI"): {"apiKey": blob}, ("CU2", "OPENAI"): {"apiKey": blob}})

        self.assertEqual("sk-sealed", vendor_keys._get_decrypted_key("CU1", "OPENAI"))
        with self.assertRaises(InvalidTag):
            vendor_keys._get_decrypted_key("CU2", "OPENAI")

    def test_a_kms_ciphertext_still_decrypts_under_the_rows_context(self):
        self._install({("CU1", "VOYAGE"): {"apiKey": _b64(b"cipher")}})

        self.assertEqual("decrypted:cipher", vendor_keys._get_decrypted_key("CU1", "VOYAGE"))
        self.assertEqual({"customerId": "CU1", "vendor": "VOYAGE"}, self.kms.calls[0]["EncryptionContext"])

    def test_a_value_that_is_not_sealed_key_v1_is_refused_before_kms(self):
        good = json.loads(base64.b64decode(seal("x", b"aad")[len(sealed_keys.SEALED_PREFIX):]))
        for stored in [
            sealed_keys.SEALED_PREFIX + "not base64!",
            sealed_keys.SEALED_PREFIX + _b64(json.dumps({**good, "v": 2}).encode("utf-8")),
            sealed_keys.SEALED_PREFIX + _b64(json.dumps({k: v for k, v in good.items() if k != "iv"}).encode("utf-8")),
        ]:
            with self.subTest(stored=stored[:40]):
                with self.assertRaises(sealed_keys.SealedValueError):
                    sealed_keys.open_sealed(stored, b"aad", self.kms)
        self.assertEqual([], self.kms.calls)

    def test_without_a_sealing_key_id_nothing_is_opened(self):
        with patch.dict(os.environ, {"SEALING_KMS_KEY_ID": ""}):
            with self.assertRaises(sealed_keys.SealedValueError):
                sealed_keys.open_sealed(seal("x", b"aad"), b"aad", self.kms)
        self.assertEqual([], self.kms.calls)


@patch.dict(os.environ, {"SEALING_KMS_KEY_ID": KEY_ID})
class SealedVectorDbConfigTests(unittest.TestCase):
    def setUp(self):
        secrets_cache.cache.clear()
        self.addCleanup(secrets_cache.cache.clear)
        self.kms = FakeKMS()
        patcher = patch.object(vector_db, "kms_client", self.kms)
        patcher.start()
        self.addCleanup(patcher.stop)

    def test_a_sealed_connection_is_one_document_under_endpoint(self):
        document = json.dumps({"endpoint": "https://in01.zillizcloud.com", "token": "zt-not-real"})
        item = {"vendor": "Zilliz", "endpoint": seal(document, sealed_keys.vector_db_aad("CU1", "Zilliz"))}

        self.assertEqual(("https://in01.zillizcloud.com", "zt-not-real"), vector_db._own_credentials("CU1", item))
        self.assertEqual(1, len(self.kms.calls))

    def test_a_sealed_connection_of_another_account_does_not_open(self):
        document = json.dumps({"endpoint": "e", "token": "t"})
        item = {"vendor": "Zilliz", "endpoint": seal(document, sealed_keys.vector_db_aad("CU1", "Zilliz"))}

        with self.assertRaises(InvalidTag):
            vector_db._own_credentials("CU2", item)

    def test_a_kms_encrypted_connection_still_decrypts_both_parts(self):
        item = {"vendor": "Zilliz", "endpoint": _b64(b"e"), "token": _b64(b"t")}

        self.assertEqual(("decrypted:e", "decrypted:t"), vector_db._own_credentials("CU1", item))

    def test_a_row_without_a_connection_is_still_not_configured(self):
        with self.assertRaises(vector_db.VectorDBNotConfigured):
            vector_db._own_credentials("CU1", {"platformClusterId": "pc-1"})


if __name__ == "__main__":
    unittest.main()
