"""
Per-customer embedding-provider API keys, read from the proxy's
CustomerVendorApiKeys table (PK customerId, SK aiVendor) and KMS-decrypted
through the process-wide secrets cache (utils.secrets_cache), or, for a key
sealed on the device that typed it ("sealed:v1:…"), opened under the row's
AAD by utils.sealed_keys (UA-635).

Embedding providers map to the vendor names the Kotlin proxy stores (its
EmbeddingVendor enum): openai -> OPENAI (one row shared with the
text-generation key), voyage -> VOYAGE (embedding-only row). Local
sentence-transformer models need no key. A HUGGINGFACE row optionally holds
the customer's Hugging Face token, used only to authenticate tokenizer
downloads from the HF Hub.

A customer's own key always wins. A PAYGO customer (or an admin-panel
account) without one runs on a platform key of kind EMBEDDING from the
process-wide pool (utils.platform_keys), of the tier their profile allows
(utils.paygo), for the model asked for: a key locked to another model is
never used, since vectors must match their collection's model (pipelines
adopt a lock up front through effective_embedding_model). A PAYGO FREE
customer at a FREE cap is refused before any key is picked
(EmbeddingLimitReached), and a PAYGO request no platform key serves gets
EmbeddingNoPlatformKey; both are EmbeddingKeyMissing, so every caller that
already stops on a missing key stops on them too. BYOK and unclassified
customers never touch the pool, and while PAYGO is off (utils.paygo) every
customer is unclassified: their own key or none, with no account or cap read.

There is deliberately no environment-variable fallback: a customer without a
stored key and without a platform tier cannot embed with hosted models
(get_embedding_model raises EmbeddingKeyMissing).
"""
import logging
import os
from dataclasses import dataclass, field
from typing import Optional, Tuple

import boto3

from encoding_library.utils import paygo, sealed_keys
from encoding_library.utils.secrets_cache import customer_key_context, kms_decrypt

logger = logging.getLogger(__name__)

CREDS_TABLE_NAME = os.environ.get("CUSTOMER_API_KEY_TABLE", "CustomerVendorApiKeys")

_PROVIDER_TO_VENDOR = {"openai": "OPENAI", "voyage": "VOYAGE"}

_HUGGINGFACE_VENDOR = "HUGGINGFACE"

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


def provider_needs_key(model_type: Optional[str]) -> bool:
    """True for hosted embedding providers (voyage/openai); False for local
    sentence-transformer models."""
    return (model_type or "").lower() in _PROVIDER_TO_VENDOR


def _has_own_key(customer_id: str, vendor: str) -> bool:
    """Whether the customer stored a key for `vendor`: one GetItem on the
    table key (customerId, aiVendor), no decrypt. One held for the account's
    deletion is none."""
    dynamodb, _ = _clients()
    item = dynamodb.Table(CREDS_TABLE_NAME).get_item(
        Key={"customerId": customer_id, "aiVendor": vendor},
        ProjectionExpression=f"apiKey, {HELD_FOR_DELETION}",
    ).get("Item") or {}
    return bool(item.get("apiKey")) and not item.get(HELD_FOR_DELETION)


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
    when the provider needs no key or the customer has not stored one.

    A key held for the account's deletion is only for what deletes
    (`for_deletion`), never for an embedding: to everyone else it is none.

    DynamoDB/KMS failures propagate — a missing key is a customer state, an
    unreachable credentials store is an infrastructure error.
    """
    vendor = _PROVIDER_TO_VENDOR.get((model_type or "").lower())
    if not vendor:
        return None
    return _get_decrypted_key(customer_id, vendor, for_deletion)


@dataclass(frozen=True)
class EmbeddingKey:
    """The key an embedding call runs on. `api_key` is the plaintext (kept
    out of repr); `platform_key_id` is set when it is a platform key, and
    `model` is the model it runs."""

    api_key: str = field(repr=False)
    platform_key_id: Optional[str] = None
    model: Optional[str] = None


def _pool():
    from encoding_library.utils.platform_keys import default_pool
    return default_pool()


def resolve_embedding_key(
    customer_id: str, model_type: Optional[str], model_name: Optional[str] = None
) -> Optional[EmbeddingKey]:
    """
    The key a hosted embedding call for the customer runs on, or None when
    the provider needs no key, or the customer has none and may not use
    platform keys (BYOK, unclassified).

    Order: a PAYGO FREE customer at a FREE cap raises EmbeddingLimitReached
    (one cached account read, then the cached cap check); the customer's own
    key (CustomerVendorApiKeys); for a PAYGO or admin-panel account, an
    EMBEDDING platform key of their tier for exactly `model_name`, else
    EmbeddingNoPlatformKey. Store failures propagate.
    """
    from encoding_library.utils.embedding_utils import EmbeddingLimitReached, EmbeddingNoPlatformKey
    from encoding_library.utils.platform_keys import KIND_EMBEDDING

    provider = (model_type or "").lower()
    vendor = _PROVIDER_TO_VENDOR.get(provider)
    if not vendor:
        return None
    account = paygo.account_of(customer_id)
    reached = paygo.check_caps(customer_id, account)
    if reached is not None:
        raise EmbeddingLimitReached(provider, reached.cap, reached.resets_at)
    own = _get_decrypted_key(customer_id, vendor)
    if own:
        return EmbeddingKey(own, None, model_name)
    tier = account.platform_tier
    if tier is None:
        return None
    selection = _pool().select(KIND_EMBEDDING, provider, tier, model_name, exact_model=True)
    if selection is None:
        logger.warning("No %s embedding platform key for customer=%s (tier %s)", provider, customer_id, tier)
        raise EmbeddingNoPlatformKey(provider)
    return EmbeddingKey(selection.api_key, selection.key_id, selection.model)


def effective_embedding_model(
    customer_id: str, model_type: Optional[str], model_name: Optional[str]
) -> Tuple[Optional[str], Optional[str]]:
    """
    The (model_type, model_name) an encode for the customer should run on:
    the one asked for, except for a customer who will run on platform keys
    (no own key for the provider, a PAYGO or admin-panel account) when only
    keys locked to another model of that provider serve their tier: then the
    lock, so the whole encode (chunking, vectors, collection) uses the
    model the key runs. Call it where an encode starts. Costs a cached
    account read and, for a pool customer, one key-row GetItem.
    """
    from encoding_library.utils.platform_keys import KIND_EMBEDDING

    provider = (model_type or "").lower()
    vendor = _PROVIDER_TO_VENDOR.get(provider)
    if not vendor:
        return model_type, model_name
    tier = paygo.account_of(customer_id).platform_tier
    if tier is None or _has_own_key(customer_id, vendor):
        return model_type, model_name
    locked = _pool().locked_model_for(KIND_EMBEDDING, provider, tier, model_name)
    return (model_type, locked) if locked else (model_type, model_name)


def get_customer_hf_token(customer_id: str) -> Optional[str]:
    """
    The customer's decrypted Hugging Face token (aiVendor=HUGGINGFACE row),
    or None when not stored.

    Unlike embedding keys, this credential is optional — a store failure
    degrades to None (anonymous Hub download) instead of propagating, and the
    token must never be exported into the process environment, which is
    shared across customers.
    """
    try:
        return _get_decrypted_key(customer_id, _HUGGINGFACE_VENDOR)
    except Exception:
        logger.warning("Failed to read HF token for customer=%s", customer_id, exc_info=True)
        return None
