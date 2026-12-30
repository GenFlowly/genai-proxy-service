"""
Per-customer embedding-provider API keys, read from the proxy's
CustomerVendorApiKeys table (PK customerId, SK aiVendor) and KMS-decrypted
through the process-wide secrets cache (utils.secrets_cache), or, for a key
sealed on the device that typed it ("sealed:v1:…"), opened under the row's
AAD by utils.sealed_keys (UA-635).

Embedding providers map to the vendor names the Kotlin proxy stores (its
EmbeddingVendor enum): openai -> OPENAI (one row shared with the
text-generation key), voyage -> VOYAGE (embedding-only row).

A customer embeds with their own stored key or not at all: there is no
platform key and no environment variable in its place.
"""
import logging
import os
from typing import Optional

import boto3

from encoding_library.utils import sealed_keys
from encoding_library.utils.secrets_cache import customer_key_context, kms_decrypt

logger = logging.getLogger(__name__)

CREDS_TABLE_NAME = os.environ.get("CUSTOMER_API_KEY_TABLE", "CustomerVendorApiKeys")

_PROVIDER_TO_VENDOR = {"openai": "OPENAI", "voyage": "VOYAGE"}

# On a row of an account that is being deleted (the proxy's AccountDeletionService): its key is there for the deletion alone.
HELD_FOR_DELETION = "heldForDeletion"

_dynamodb = None
_kms = None


def _clients():
    global _dynamodb, _kms
    region = os.environ.get("AWS_REGION", "us-east-1")
    if _dynamodb is None:
        _dynamodb = boto3.resource("dynamodb", region_name=region)
    if _kms is None:
        _kms = boto3.client("kms", region_name=region)
    return _dynamodb, _kms


def _get_decrypted_key(customer_id: str, vendor: str, for_deletion: bool = False) -> Optional[str]:
    dynamodb, kms = _clients()
    table = dynamodb.Table(CREDS_TABLE_NAME)
    response = table.get_item(Key={"customerId": customer_id, "aiVendor": vendor})
    item = response.get("Item") or {}
    encrypted = item.get("apiKey")
    if not encrypted or (item.get(HELD_FOR_DELETION) and not for_deletion):
        return None
    return decrypt_vendor_key(encrypted, customer_id, vendor, kms) or None


def decrypt_vendor_key(stored: str, customer_id: str, vendor: str, kms_client=None) -> str:
    """The plaintext of a CustomerVendorApiKeys.apiKey value: a key sealed on the
    device (UA-635) opens under the row's AAD, a KMS ciphertext under the row's
    context (UA-510); both read through the process-wide secrets cache."""
    context = customer_key_context(customer_id, vendor)
    if sealed_keys.is_sealed(stored):
        return sealed_keys.open_sealed(stored, sealed_keys.vendor_key_aad(customer_id, vendor), kms_client, context)
    return kms_decrypt(stored, kms_client, context=context)


def get_customer_embedding_key(customer_id: str, model_type: Optional[str], *, for_deletion: bool = False) -> Optional[str]:
    """
    The customer's decrypted API key for a hosted embedding provider, or None
    when it is no hosted provider or the customer has not stored one.

    A key held for the account's deletion is only for what deletes
    (`for_deletion`), never for an embedding: to everyone else it is none.

    DynamoDB/KMS failures propagate — a missing key is a customer state, an
    unreachable credentials store is an infrastructure error.
    """
    vendor = _PROVIDER_TO_VENDOR.get((model_type or "").lower())
    if not vendor:
        return None
    return _get_decrypted_key(customer_id, vendor, for_deletion)
