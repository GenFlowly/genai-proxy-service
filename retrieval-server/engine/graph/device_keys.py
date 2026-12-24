"""
Re-wrapping an account's stored keys for one Mac (UA-634, "keys come down").

A key stored in the cloud is either KMS-encrypted by the proxy (opened with its
row's EncryptionContext, as graph/credentials.py opens an LLM key) or sealed on
the device that typed it ("sealed:v1:", opened as graph/tool_credentials.py
opens a tool credential). Only this process may open either (UA-510 step 4),
so the proxy relays the stored values here and gets back each plaintext
encrypted for the Mac's device key alone:

  ECDH(P-256, a fresh ephemeral key, the device's registered public key)
  → HKDF-SHA256 (no salt, info "gfy-device-key:v1", 32 bytes)
  → AES-256-GCM with the AAD "gfy-device-key:v1\\n{customerId}\\n{deviceId}\\n{kind}\\n{vendor}"

The blob the Mac gets: {v: 1, deviceKeyId, ephemeralPublicKey (SPKI, base64),
iv, ciphertext (tag appended), aad}. `deviceKeyId` is the SHA-256 (hex) of the
device public key's SPKI DER, so a Mac knows a blob is for its current key
before it tries. A plaintext lives here for the one call that wraps it: it is
never logged, never stored, and the wrapped copy is useless to anyone without
the device's private key, the proxy included.
"""
import base64
import binascii
import hashlib
import json
import os
import secrets
from typing import Optional

from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import ec
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from cryptography.hazmat.primitives.kdf.hkdf import HKDF
from encoding_library.utils.secrets_cache import kms_decrypt

from graph.tool_credentials import SEALED_PREFIX, SEALING_ALGORITHM, SealedCredentialError, sealed_aad

BLOB_VERSION = 1
DEVICE_KEY_INFO = b"gfy-device-key:v1"
VENDOR_KEY_SEALED_AAD_PREFIX = "gfy-vendor-key:v1"
VECTOR_DB_SEALED_AAD_PREFIX = "gfy-vectordb:v1"
KINDS = ("llm", "embedding", "vectordb", "search", "tool")
_IV_BYTES = 12
_AES_KEY_BYTES = 32


class DeviceKeyError(ValueError):
    """A device public key that isn't a P-256 SPKI key."""


class StoredKeyError(ValueError):
    """A stored value that can't be opened: wrong shape, wrong row, or a context for another customer."""


def _b64(data: bytes) -> str:
    return base64.b64encode(data).decode("ascii")


def device_aad(customer_id: str, device_id: str, kind: str, vendor: str) -> bytes:
    """What a wrapped key is bound to: the account, the Mac, the kind and the vendor, so a blob
    copied to another Mac or another row opens nowhere."""
    return b"\n".join(part.encode("utf-8") for part in (DEVICE_KEY_INFO.decode("ascii"), customer_id, device_id, kind, vendor))


def vendor_key_sealed_aad(customer_id: str, vendor: str) -> bytes:
    """The AES-GCM additional data an LLM or embedding key sealed on a device is bound to: the
    account and the vendor it is stored under. The Mac that seals a key UP must use the same."""
    return f"{VENDOR_KEY_SEALED_AAD_PREFIX}\n{customer_id}\n{vendor}".encode("utf-8")


def vector_db_sealed_aad(customer_id: str, vendor: str) -> bytes:
    """The additional data a vector DB connection sealed on a device is bound to; the sealed
    plaintext is the whole `{"endpoint", "token"}` document."""
    return f"{VECTOR_DB_SEALED_AAD_PREFIX}\n{customer_id}\n{vendor}".encode("utf-8")


def load_device_public_key(spki_b64: str) -> ec.EllipticCurvePublicKey:
    try:
        key = serialization.load_der_public_key(base64.b64decode(spki_b64, validate=True))
    except (binascii.Error, ValueError, TypeError) as e:
        raise DeviceKeyError("not an SPKI public key") from e
    if not isinstance(key, ec.EllipticCurvePublicKey) or not isinstance(key.curve, ec.SECP256R1):
        raise DeviceKeyError("not a P-256 key")
    return key


def device_key_id(spki_b64: str) -> str:
    """How a Mac recognises its own key in a blob: the SHA-256 of the SPKI DER, hex."""
    return hashlib.sha256(base64.b64decode(spki_b64)).hexdigest()


def wrap_for_device(plaintext: str, device_public_key_b64: str, customer_id: str, device_id: str, kind: str,
                    vendor: str) -> dict:
    """The plaintext encrypted for the device alone (module docstring); the device key is checked first."""
    device_key = load_device_public_key(device_public_key_b64)
    ephemeral = ec.generate_private_key(ec.SECP256R1())
    shared = ephemeral.exchange(ec.ECDH(), device_key)
    aes_key = HKDF(algorithm=hashes.SHA256(), length=_AES_KEY_BYTES, salt=None, info=DEVICE_KEY_INFO).derive(shared)
    iv = secrets.token_bytes(_IV_BYTES)
    aad = device_aad(customer_id, device_id, kind, vendor)
    ciphertext = AESGCM(aes_key).encrypt(iv, plaintext.encode("utf-8"), aad)
    ephemeral_spki = ephemeral.public_key().public_bytes(serialization.Encoding.DER,
                                                         serialization.PublicFormat.SubjectPublicKeyInfo)
    return {
        "v": BLOB_VERSION,
        "deviceKeyId": device_key_id(device_public_key_b64),
        "ephemeralPublicKey": _b64(ephemeral_spki),
        "iv": _b64(iv),
        "ciphertext": _b64(ciphertext),
        "aad": aad.decode("utf-8"),
    }


def unwrap_on_device(blob: dict, device_private_key: ec.EllipticCurvePrivateKey) -> str:
    """The device's side, as the Mac does it in Electron; here for the round-trip tests."""
    ephemeral = load_device_public_key(blob["ephemeralPublicKey"])
    shared = device_private_key.exchange(ec.ECDH(), ephemeral)
    aes_key = HKDF(algorithm=hashes.SHA256(), length=_AES_KEY_BYTES, salt=None, info=DEVICE_KEY_INFO).derive(shared)
    plaintext = AESGCM(aes_key).decrypt(base64.b64decode(blob["iv"]), base64.b64decode(blob["ciphertext"]),
                                        blob["aad"].encode("utf-8"))
    return plaintext.decode("utf-8")


# --- opening what the cloud stores -------------------------------------------------

def _open_sealed(stored: str, aad: bytes, kms) -> str:
    """A value sealed on a device: KMS unwraps the one-off AES key with the sealing key, AES-GCM
    opens the ciphertext under the row's AAD. Not cached: a re-wrap is one call per key."""
    key_id = os.environ.get("SEALING_KMS_KEY_ID", "").strip()
    if not key_id:
        raise SealedCredentialError("SEALING_KMS_KEY_ID is not set")
    try:
        sealed = json.loads(base64.b64decode(stored[len(SEALED_PREFIX):], validate=True))
        wrapped = base64.b64decode(sealed["wrappedKey"], validate=True)
        iv = base64.b64decode(sealed["iv"], validate=True)
        ciphertext = base64.b64decode(sealed["ciphertext"], validate=True)
    except (binascii.Error, KeyError, TypeError, ValueError):
        raise SealedCredentialError("not a sealed key v1") from None
    if sealed.get("v") != 1:
        raise SealedCredentialError("not a sealed key v1")
    aes_key = kms.decrypt(KeyId=key_id, CiphertextBlob=wrapped, EncryptionAlgorithm=SEALING_ALGORITHM)["Plaintext"]
    return AESGCM(aes_key).decrypt(iv, ciphertext, aad).decode("utf-8")


def _sealed_aad_for(kind: str, vendor: str, customer_id: str) -> bytes:
    if kind in ("search", "tool"):
        return sealed_aad(customer_id, vendor)
    if kind == "vectordb":
        return vector_db_sealed_aad(customer_id, vendor)
    return vendor_key_sealed_aad(customer_id, vendor)


def _check_context(context: Optional[dict], customer_id: str) -> Optional[dict]:
    if context is None:
        return None
    if not isinstance(context, dict) or not all(isinstance(k, str) and isinstance(v, str) for k, v in context.items()):
        raise StoredKeyError("the context is not a map of strings")
    if context.get("customerId", customer_id) != customer_id:
        raise StoredKeyError("the context names another customer")
    return context or None


def open_stored(value: str, kind: str, vendor: str, customer_id: str, kms, context: Optional[dict] = None) -> str:
    """The plaintext of a stored value: sealed, or KMS-encrypted under `context` (the row's
    EncryptionContext, none for a vector DB or tool row)."""
    if not isinstance(value, str) or not value:
        raise StoredKeyError("no stored value")
    if value.startswith(SEALED_PREFIX):
        try:
            return _open_sealed(value, _sealed_aad_for(kind, vendor, customer_id), kms)
        except SealedCredentialError:
            raise
        except Exception as e:
            raise StoredKeyError("the sealed value did not open") from e
    try:
        return kms_decrypt(value, kms, context=_check_context(context, customer_id))
    except StoredKeyError:
        raise
    except Exception as e:
        raise StoredKeyError("the stored value did not decrypt") from e


def plaintext_for_device(item: dict, customer_id: str, kms) -> str:
    """What the Mac stores for one key: the key itself, except a web-search credential's `api_key`
    out of its JSON map and a vector DB's token with its endpoint as `{"token", "endpoint"}`."""
    kind, vendor = item["kind"], item["vendor"]
    opened = open_stored(item.get("value"), kind, vendor, customer_id, kms, item.get("context"))
    if kind == "search":
        try:
            api_key = json.loads(opened).get("api_key")
        except (ValueError, AttributeError):
            api_key = None
        if not isinstance(api_key, str) or not api_key:
            raise StoredKeyError("the web-search credential holds no api_key")
        return api_key
    if kind == "vectordb":
        if item.get("endpoint") is None:
            # Sealed on the device: the stored value is the whole document.
            try:
                document = json.loads(opened)
                token, endpoint = document["token"], document["endpoint"]
            except (ValueError, KeyError, TypeError):
                raise StoredKeyError("the sealed vector DB document holds no token and endpoint") from None
            return json.dumps({"token": token, "endpoint": endpoint}, separators=(",", ":"))
        endpoint = open_stored(item.get("endpoint"), kind, vendor, customer_id, kms, item.get("context"))
        return json.dumps({"token": opened, "endpoint": endpoint}, separators=(",", ":"))
    return opened
