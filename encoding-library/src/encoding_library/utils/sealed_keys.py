"""
Keys sealed on the device that typed them (P-UA-41 sealed key v1, UA-635).

A customer's LLM key, embedding key or vector DB connection may be stored as
"sealed:v1:" + base64 of {v, keyId, wrappedKey, iv, ciphertext}: AES-256-GCM
over the value, the AES key wrapped with RSAES_OAEP_SHA_256 by the KMS key
SEALING_KMS_KEY_ID names. The proxy stored it as it came and cannot open it;
every reader of those rows (the retrieval server, the encoding lambdas) opens
it here, under the row's own additional data, so a blob copied to another
account, vendor or table fails.

The AAD per kind, the stored name of the row's vendor in it:
  CustomerVendorApiKeys.apiKey     gfy-vendor-key:v1\\n{customerId}\\n{aiVendor}
                                   (LLM and embedding keys share the table and
                                   OPENAI shares one row, so one AAD; a staging
                                   item `VENDOR#PENDING` seals under VENDOR)
  CustomerVectorDBConfig.endpoint  gfy-vectordb:v1\\n{customerId}\\n{vendor}
                                   over the JSON document {"endpoint", "token"}

The opened text goes through the process-wide secrets cache under the stored
value and the row, as a KMS ciphertext does.
"""
import base64
import binascii
import json
import os
from typing import Dict, Optional

from encoding_library.utils import secrets_cache
from encoding_library.utils.secrets_cache import STAGED_SUFFIX

SEALED_PREFIX = "sealed:v1:"
SEALING_ALGORITHM = "RSAES_OAEP_SHA_256"
VENDOR_KEY_AAD_PREFIX = "gfy-vendor-key:v1"
VECTOR_DB_AAD_PREFIX = "gfy-vectordb:v1"


class SealedValueError(ValueError):
    """A sealed value that isn't sealed key v1, or no sealing key is configured."""


def is_sealed(stored: Optional[str]) -> bool:
    return bool(stored) and stored.startswith(SEALED_PREFIX)


def vendor_key_aad(customer_id: str, vendor: str) -> bytes:
    """The AAD of a CustomerVendorApiKeys row, its staging suffix dropped so a key
    promoted from `VENDOR#PENDING` opens under the vendor it was sealed for."""
    bare = vendor[: -len(STAGED_SUFFIX)] if vendor.endswith(STAGED_SUFFIX) else vendor
    return f"{VENDOR_KEY_AAD_PREFIX}\n{customer_id}\n{bare}".encode("utf-8")


def vector_db_aad(customer_id: str, vendor: str) -> bytes:
    return f"{VECTOR_DB_AAD_PREFIX}\n{customer_id}\n{vendor}".encode("utf-8")


def open_sealed(stored: str, aad: bytes, kms_client=None, context: Optional[Dict[str, str]] = None) -> str:
    """The text sealed in `stored`: KMS unwraps the AES key with the sealing key,
    then AES-GCM opens the ciphertext under `aad`. Another row's blob, a tampered
    one or one for another key raises. `context` scopes the cache entry to the
    row, as kms_decrypt's EncryptionContext does."""
    from cryptography.hazmat.primitives.ciphers.aead import AESGCM

    def decrypt() -> bytes:
        key_id = os.environ.get("SEALING_KMS_KEY_ID", "").strip()
        if not key_id:
            raise SealedValueError("SEALING_KMS_KEY_ID is not set")
        try:
            sealed = json.loads(base64.b64decode(stored[len(SEALED_PREFIX):], validate=True))
            wrapped = base64.b64decode(sealed["wrappedKey"], validate=True)
            iv = base64.b64decode(sealed["iv"], validate=True)
            ciphertext = base64.b64decode(sealed["ciphertext"], validate=True)
        except (binascii.Error, KeyError, TypeError, ValueError):
            raise SealedValueError("not a sealed key v1") from None
        if sealed.get("v") != 1:
            raise SealedValueError("not a sealed key v1")
        client = kms_client if kms_client is not None else secrets_cache._default_kms_client()
        aes_key = client.decrypt(KeyId=key_id, CiphertextBlob=wrapped, EncryptionAlgorithm=SEALING_ALGORITHM)["Plaintext"]
        return AESGCM(aes_key).decrypt(iv, ciphertext, aad)

    return secrets_cache.cache.get_or_decrypt(stored, decrypt, context)
