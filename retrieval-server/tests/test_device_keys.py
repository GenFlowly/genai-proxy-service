"""Keys re-wrapped for one Mac (UA-634): a stored value opens here only, the
plaintext comes back encrypted for the device key alone, and the route takes
nothing it can't check. Run with `python -m unittest tests.test_device_keys`."""
import base64
import json
import logging
import unittest
from unittest.mock import MagicMock, patch

from cryptography.exceptions import InvalidTag
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import ec, padding, rsa
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from encoding_library.utils import secrets_cache
from fastapi import FastAPI
from fastapi.testclient import TestClient

from graph import device_keys
from graph.tool_credentials import SEALED_PREFIX, sealed_aad
from routes import device_keys as route

CUSTOMER = "cust-1"
DEVICE = "7f1c2d3e-4a5b-4c6d-8e9f-0a1b2c3d4e5f"
SEALING_KEY_ID = "arn:aws:kms:us-east-1:000000000000:key/test-sealing"
OAEP = padding.OAEP(mgf=padding.MGF1(algorithm=hashes.SHA256()), algorithm=hashes.SHA256(), label=None)
SEALING_PRIVATE = rsa.generate_private_key(public_exponent=65537, key_size=2048)


def _b64(data: bytes) -> str:
    return base64.b64encode(data).decode("ascii")


def device_pair():
    private = ec.generate_private_key(ec.SECP256R1())
    spki = private.public_key().public_bytes(serialization.Encoding.DER, serialization.PublicFormat.SubjectPublicKeyInfo)
    return private, _b64(spki)


def fake_kms():
    """The fake KMS of the tool-credential tests: a plain Decrypt hands the ciphertext back as the
    plaintext (so "enc:<text>" stands for the proxy's ciphertext), an RSA one unwraps with the test key."""
    kms = MagicMock()

    def decrypt(**kwargs):
        if "EncryptionAlgorithm" not in kwargs:
            kms.contexts.append(kwargs.get("EncryptionContext"))
            return {"Plaintext": kwargs["CiphertextBlob"]}
        assert kwargs["KeyId"] == SEALING_KEY_ID and kwargs["EncryptionAlgorithm"] == "RSAES_OAEP_SHA_256", kwargs
        return {"Plaintext": SEALING_PRIVATE.decrypt(kwargs["CiphertextBlob"], OAEP)}

    kms.contexts = []
    kms.decrypt.side_effect = decrypt
    return kms


def encrypted(text: str) -> str:
    """What the proxy stores: base64 of the (fake) KMS ciphertext."""
    return _b64(text.encode("utf-8"))


def sealed(plaintext: str, aad: bytes) -> str:
    aes_key, iv = b"k" * 32, b"i" * 12
    body = {"v": 1, "keyId": SEALING_KEY_ID, "wrappedKey": _b64(SEALING_PRIVATE.public_key().encrypt(aes_key, OAEP)),
            "iv": _b64(iv), "ciphertext": _b64(AESGCM(aes_key).encrypt(iv, plaintext.encode("utf-8"), aad))}
    return SEALED_PREFIX + _b64(json.dumps(body).encode("utf-8"))


class WrapForDeviceTest(unittest.TestCase):
    def setUp(self):
        secrets_cache.cache.clear()
        self.private, self.public = device_pair()

    def test_a_blob_opens_with_the_device_private_key_and_names_the_key_it_is_for(self):
        blob = device_keys.wrap_for_device("sk-live-1", self.public, CUSTOMER, DEVICE, "llm", "OPENAI")
        self.assertEqual(blob["v"], 1)
        self.assertEqual(blob["deviceKeyId"], device_keys.device_key_id(self.public))
        self.assertEqual(blob["aad"], f"gfy-device-key:v1\n{CUSTOMER}\n{DEVICE}\nllm\nOPENAI")
        self.assertEqual(device_keys.unwrap_on_device(blob, self.private), "sk-live-1")
        self.assertNotIn("sk-live-1", json.dumps(blob))

    def test_another_mac_or_another_row_cannot_open_it(self):
        other, _ = device_pair()
        blob = device_keys.wrap_for_device("sk-live-1", self.public, CUSTOMER, DEVICE, "llm", "OPENAI")
        with self.assertRaises(InvalidTag):
            device_keys.unwrap_on_device(blob, other)
        moved = {**blob, "aad": f"gfy-device-key:v1\n{CUSTOMER}\n{DEVICE}\nllm\nCLAUDE"}
        with self.assertRaises(InvalidTag):
            device_keys.unwrap_on_device(moved, self.private)

    def test_every_wrap_uses_a_fresh_ephemeral_key(self):
        a = device_keys.wrap_for_device("x", self.public, CUSTOMER, DEVICE, "llm", "OPENAI")
        b = device_keys.wrap_for_device("x", self.public, CUSTOMER, DEVICE, "llm", "OPENAI")
        self.assertNotEqual(a["ephemeralPublicKey"], b["ephemeralPublicKey"])
        self.assertNotEqual(a["ciphertext"], b["ciphertext"])

    def test_only_a_p256_spki_key_is_a_device_key(self):
        rsa_spki = _b64(SEALING_PRIVATE.public_key().public_bytes(serialization.Encoding.DER,
                                                                   serialization.PublicFormat.SubjectPublicKeyInfo))
        for bad in ("not base64!", _b64(b"junk"), rsa_spki):
            with self.assertRaises(device_keys.DeviceKeyError):
                device_keys.wrap_for_device("x", bad, CUSTOMER, DEVICE, "llm", "OPENAI")


class OpenStoredTest(unittest.TestCase):
    def setUp(self):
        secrets_cache.cache.clear()
        self.kms = fake_kms()
        patcher = patch.dict("os.environ", {"SEALING_KMS_KEY_ID": SEALING_KEY_ID})
        patcher.start()
        self.addCleanup(patcher.stop)

    def test_a_proxy_encrypted_llm_key_opens_under_its_rows_context(self):
        item = {"kind": "llm", "vendor": "CLAUDE", "value": encrypted("sk-ant-1"),
                "context": {"customerId": CUSTOMER, "vendor": "CLAUDE"}}
        self.assertEqual(device_keys.plaintext_for_device(item, CUSTOMER, self.kms), "sk-ant-1")
        self.assertEqual(self.kms.contexts, [{"customerId": CUSTOMER, "vendor": "CLAUDE"}])

    def test_a_context_naming_another_customer_is_refused_before_kms(self):
        item = {"kind": "llm", "vendor": "CLAUDE", "value": encrypted("sk-ant-1"),
                "context": {"customerId": "cust-2", "vendor": "CLAUDE"}}
        with self.assertRaises(device_keys.StoredKeyError):
            device_keys.plaintext_for_device(item, CUSTOMER, self.kms)
        self.assertEqual(self.kms.contexts, [])

    def test_a_sealed_tool_credential_opens_under_its_row_and_search_hands_the_api_key_alone(self):
        value = sealed(json.dumps({"api_key": "tvly-1"}), sealed_aad(CUSTOMER, "WEB_SEARCH"))
        item = {"kind": "search", "vendor": "WEB_SEARCH", "value": value}
        self.assertEqual(device_keys.plaintext_for_device(item, CUSTOMER, self.kms), "tvly-1")
        with self.assertRaises(device_keys.StoredKeyError):
            device_keys.plaintext_for_device({**item, "vendor": "OTHER_TOOL", "kind": "tool"}, CUSTOMER, self.kms)

    def test_a_sealed_vendor_key_opens_under_the_vendor_key_aad(self):
        value = sealed("sk-x-1", device_keys.vendor_key_sealed_aad(CUSTOMER, "xai"))
        self.assertEqual(device_keys.plaintext_for_device({"kind": "llm", "vendor": "xai", "value": value}, CUSTOMER, self.kms), "sk-x-1")

    def test_a_vector_db_row_hands_its_token_and_endpoint_together(self):
        item = {"kind": "vectordb", "vendor": "Zilliz", "value": encrypted("tok"), "endpoint": encrypted("https://z.example")}
        self.assertEqual(json.loads(device_keys.plaintext_for_device(item, CUSTOMER, self.kms)),
                         {"token": "tok", "endpoint": "https://z.example"})

    def test_a_vector_db_connection_sealed_on_the_device_hands_the_document_apart(self):
        document = json.dumps({"endpoint": "https://z.example", "token": "tok"})
        value = sealed(document, device_keys.vector_db_sealed_aad(CUSTOMER, "Zilliz"))
        item = {"kind": "vectordb", "vendor": "Zilliz", "value": value}
        self.assertEqual(json.loads(device_keys.plaintext_for_device(item, CUSTOMER, self.kms)),
                         {"token": "tok", "endpoint": "https://z.example"})
        with self.assertRaises(device_keys.StoredKeyError):
            device_keys.plaintext_for_device({**item, "value": sealed("not a document", device_keys.vector_db_sealed_aad(CUSTOMER, "Zilliz"))}, CUSTOMER, self.kms)

    def test_a_value_that_will_not_open_is_a_stored_key_error(self):
        self.kms.decrypt.side_effect = RuntimeError("denied")
        with self.assertRaises(device_keys.StoredKeyError):
            device_keys.plaintext_for_device({"kind": "llm", "vendor": "OPENAI", "value": "AAAA"}, CUSTOMER, self.kms)


def client():
    app = FastAPI()
    app.include_router(route.router)
    return TestClient(app)


class RewrapRouteTest(unittest.TestCase):
    def setUp(self):
        secrets_cache.cache.clear()
        self.private, self.public = device_pair()
        self.kms = fake_kms()
        patcher = patch.object(route, "kms_client", return_value=self.kms)
        patcher.start()
        self.addCleanup(patcher.stop)

    def body(self, keys):
        return {"deviceId": DEVICE, "devicePublicKey": self.public, "keys": keys}

    def post(self, body, customer=CUSTOMER):
        return client().post("/keys/rewrap", json=body, headers={"X-Customer-Id": customer} if customer else {})

    def test_wraps_each_key_for_the_device_and_lists_the_ones_that_did_not_open(self):
        self.kms.decrypt.side_effect = lambda **kw: (_ for _ in ()).throw(RuntimeError("denied")) if kw["CiphertextBlob"] == b"bad" \
            else {"Plaintext": kw["CiphertextBlob"]}
        with self.assertLogs(route.logger, level="INFO") as logs:
            response = self.post(self.body([
                {"kind": "llm", "vendor": "OPENAI", "value": encrypted("sk-1"), "context": {"customerId": CUSTOMER, "vendor": "OPENAI"}},
                {"kind": "embedding", "vendor": "VOYAGE", "value": encrypted("bad")},
            ]))
        self.assertEqual(response.status_code, 200)
        body = response.json()
        self.assertEqual([(k["kind"], k["vendor"]) for k in body["keys"]], [("llm", "OPENAI")])
        self.assertEqual(body["failed"], [{"kind": "embedding", "vendor": "VOYAGE", "code": "KEY_STORE_UNAVAILABLE"}])
        self.assertEqual(device_keys.unwrap_on_device(body["keys"][0]["blob"], self.private), "sk-1")
        self.assertEqual(body["keys"][0]["blob"]["aad"], f"gfy-device-key:v1\n{CUSTOMER}\n{DEVICE}\nllm\nOPENAI")
        self.assertNotIn("sk-1", "\n".join(logs.output))
        self.assertNotIn(encrypted("sk-1"), "\n".join(logs.output))

    def test_no_identity_a_bad_device_or_a_bad_item_is_refused_whole(self):
        good = {"kind": "llm", "vendor": "OPENAI", "value": encrypted("sk-1")}
        self.assertEqual(self.post(self.body([good]), customer=None).status_code, 400)
        self.assertEqual(self.post({**self.body([good]), "deviceId": "../x"}).json()["code"], "DESKTOP_RUNNER_ID_INVALID")
        self.assertEqual(self.post({**self.body([good]), "devicePublicKey": _b64(b"junk")}).json()["code"], "DEVICE_INVALID")
        self.assertEqual(self.post(self.body([{"kind": "ssh", "vendor": "x", "value": "v"}])).json()["code"], "INVALID_REQUEST_BODY")
        self.assertEqual(self.post(self.body([{"kind": "llm", "vendor": "OPENAI", "value": encrypted("x"), "context": "no"}])).status_code, 400)
        self.assertEqual(self.post(self.body("keys")).status_code, 400)
        self.assertEqual(self.kms.contexts, [])

    def test_an_empty_list_is_fine_and_nothing_is_logged_at_warning(self):
        with self.assertNoLogs(route.logger, level=logging.WARNING):
            response = self.post(self.body([]))
        self.assertEqual(response.json(), {"keys": [], "failed": []})


if __name__ == "__main__":
    unittest.main()
