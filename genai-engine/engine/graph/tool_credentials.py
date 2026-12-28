"""
Resolve a customer's THIRD-PARTY TOOL credentials at call time from DynamoDB.

Sibling of graph/credentials.py, which does the same job for LLM vendor keys.
The rules are identical and deliberate:

  * resolved at call time, never carried in graph state — RetrievalState is the
    LangGraph checkpointer's channel schema and is written to Postgres on every
    durable super-step (see DURABLE_AGENTS_DBOS_PLAN.md §5.5),
  * never placed in a process environment variable — this service runs one
    uvicorn process on one event loop, so os.environ is shared by every
    concurrent tenant and a per-customer value there would be a cross-tenant
    key swap under load, not merely a race,
  * memoized for the lifetime of one resolver instance, so a run works from
    a snapshot (a rotation mid-run does not change keys under it) and a
    looping agent does a single DynamoDB read per credential rather than one
    per call,
  * decrypted through encoding_library.utils.secrets_cache.kms_decrypt, the
    process-wide cache keyed by the stored ciphertext: one KMS Decrypt per
    ciphertext per TTL per process, not one per run.

Storage mirrors the Kotlin proxy's `CustomerToolCredentials` table, written by
CustomerCredentialsService.storeToolCredentials:
  PK = customerId
  SK = toolType     — the credential reference, e.g. "WEB_SEARCH"
  credentials       — base64 KMS ciphertext of a JSON object of string values,
                      or a key sealed on the device: "sealed:v1:" + base64 of
                      {v, keyId, wrappedKey, iv, ciphertext} (see _open_sealed)
  authType          — "api_key" | "oauth2" (oauth2 blobs additionally carry
                      refresh_token / access_token / access_token_expiry;
                      refresh is the proxy's job, not this module's)
  settings          — OPTIONAL plain-JSON object of NON-SECRET per-tool config
                      the customer set in Settings → Tools (e.g. WEB_SEARCH's
                      "max_searches_per_turn"). Never encrypted, may exist on
                      an item that stores no credentials at all (a customer on
                      the platform key tuning limits), and is fetched in the
                      same GetItem as the credentials — no extra round trip.
  keyAddresses      — JSON {"key", "addresses"}: where the credentials may be
                      sent (graph_tools/providers/keys.py), and the SHA-256 of the stored
                      `credentials` it was written for. One that names another
                      stored value is no list: the key was replaced since.

Where a key may go is decided here and nowhere else. What a caller gets is a
StoredKey, which gives its values only for an address on the list:
  * a built-in tool's key (BUILT_IN_ADDRESSES) goes to that tool's provider,
    whatever its row or a connector says,
  * a key with a list goes to the addresses on it; a list that can't be read
    allows none,
  * a key without one was stored before keys had lists, or by an app that names
    no address. It goes anywhere until the proxy's KeyAddressMigration has
    written every key's list and left its marker (MIGRATION_KEY, in this same
    table, so what can read a key can read it), and nowhere after that.
From the marker on, a connector's key also goes only where in a request a
server reads a key and publishes none (keys.misplaced_key); a tool that puts it
elsewhere works until then. A marker that can't be read counts as there.

The CMK id is embedded in the ciphertext blob, so no key id is passed — the
same as graph/credentials.py and KMSProvider on the Kotlin side, which caches
the same way.

A sealed key (P-UA-41, sealed key v1) was encrypted on the device that typed
it, so the proxy never saw it: AES-256-GCM over the JSON map, with the AAD
"gfy-tool-credential:v1\n{customerId}\n{toolType}", and the AES key wrapped
with RSAES_OAEP_SHA_256 by the KMS key SEALING_KMS_KEY_ID names. It is opened
here only, with the row's own customerId and toolType as the AAD, so a blob
copied to another account or tool fails. The opened map goes through the same
process-wide secrets cache, keyed by the stored value and the row.
"""
import base64
import binascii
import hashlib
import json
import logging
import os
from typing import Iterable, Optional

from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from encoding_library.utils import secrets_cache
from encoding_library.utils.secrets_cache import kms_decrypt
from graph_tools.providers.keys import StoredKey
import ports
from ports.cloud.lazy import boto3

logger = logging.getLogger(__name__)

# Table holding per-customer third-party tool credentials. Overridable for
# tests/other envs; defaults to the proxy's table name.
TOOL_CREDS_TABLE_NAME = os.environ.get(
    "CUSTOMER_TOOL_CREDENTIAL_TABLE", "CustomerToolCredentials"
)

# The names the platform's own tools keep their key under, and the one address
# each goes to. The proxy's BUILT_IN_TOOL_TYPES has the same names.
BUILT_IN_ADDRESSES = {"WEB_SEARCH": "https://api.tavily.com"}

# The proxy's KeyAddressMigration writes this item once every key has its list.
MIGRATION_KEY = {"customerId": "SYSTEM#MIGRATION#KEY_ADDRESSES", "toolType": "DONE"}

SEALED_PREFIX = "sealed:v1:"
SEALED_AAD_PREFIX = "gfy-tool-credential:v1"
SEALING_ALGORITHM = "RSAES_OAEP_SHA_256"


class SealedCredentialError(ValueError):
    """A sealed value that isn't sealed key v1, or no sealing key is configured."""


def sealed_aad(customer_id: str, tool_type: str) -> bytes:
    """The AES-GCM additional data a key for this row was sealed under."""
    return f"{SEALED_AAD_PREFIX}\n{customer_id}\n{tool_type}".encode("utf-8")


def _open_sealed(stored: str, customer_id: str, tool_type: str, kms) -> str:
    """The JSON text sealed in `stored`: KMS unwraps the AES key with the
    sealing key, then AES-GCM opens the ciphertext under this row's AAD. A
    blob of another row, a tampered one or one for another key raises."""
    def decrypt() -> bytes:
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
        aes_key = kms.decrypt(
            KeyId=key_id, CiphertextBlob=wrapped, EncryptionAlgorithm=SEALING_ALGORITHM
        )["Plaintext"]
        return AESGCM(aes_key).decrypt(iv, ciphertext, sealed_aad(customer_id, tool_type))

    return secrets_cache.cache.get_or_decrypt(
        stored, decrypt, {"customerId": customer_id, "toolType": tool_type}
    )


def _listed_addresses(item: dict, stored: str) -> Optional[list[str]]:
    """The addresses the row lists for the key it stores, [] for a list that can't be read; None without one."""
    raw = item.get("keyAddresses")
    if not raw:
        return None
    try:
        listed = json.loads(raw)
        key, addresses = listed["key"], listed["addresses"]
        if not isinstance(key, str) or not isinstance(addresses, list):
            raise ValueError("not a key's addresses")
    except (KeyError, TypeError, ValueError):
        logger.error("A stored key's addresses can't be read — it goes nowhere")
        return []
    if key != hashlib.sha256(stored.encode("utf-8")).hexdigest():
        return None
    return [address for address in addresses if isinstance(address, str)]


# Read until the marker is there, and never again: taking it away needs a restart (the proxy's development.md).
_every_key_listed = False


def _is_every_key_listed(table) -> bool:
    """Whether the migration is done; True as well when that can't be read, which allows less."""
    global _every_key_listed
    if not _every_key_listed:
        try:
            _every_key_listed = bool((table.get_item(Key=MIGRATION_KEY).get("Item") or {}).get("completedAt"))
        except Exception:
            logger.exception("Could not read whether every key has its addresses — a key without them goes nowhere")
            return True
    return _every_key_listed


class ToolCredentialResolver:
    """
    Per-run resolver for a customer's tool credentials.

    Create ONE instance per graph run and reuse it across tool calls: it
    memoizes each decrypted blob for the resolver's lifetime, the run's
    snapshot. The decrypt reads through the process-wide secrets cache, so a
    new resolver over an unchanged credential makes no KMS call. The instance
    (and its decrypted secrets) lives only for the run and must never be
    placed in graph state or a DBOS workflow input/step output — all of those
    are checkpointed to Postgres.

    Every lookup is blocking boto3, so callers on the event loop must invoke
    `resolve` through asyncio.to_thread (the tool executor does).
    """

    def __init__(self, dynamodb_resource=None, kms_client=None):
        self._ddb = dynamodb_resource
        self._kms = kms_client
        # (customer_id, credential_ref) -> (the key, plain settings); a miss,
        # a key without values, is cached too.
        self._cache: dict[tuple[str, str], tuple[StoredKey, dict]] = {}

    def _clients(self):
        if self._ddb is None or self._kms is None:
            region = os.getenv("AWS_REGION", "us-east-1")
            if self._ddb is None:
                self._ddb = boto3.resource("dynamodb", region_name=region)
            if self._kms is None:
                self._kms = boto3.client("kms", region_name=region)
        return self._ddb, self._kms

    @staticmethod
    def _parse_settings(raw, customer_id: str, credential_ref: str) -> dict:
        """Plain-JSON `settings` attribute → dict of strings; anything
        malformed degrades to {} (defaults apply) rather than raising — a bad
        stored setting must never take search down with it."""
        if not raw:
            return {}
        try:
            settings = json.loads(raw)
        except (TypeError, ValueError):
            logger.warning(
                "Malformed tool settings for customer=%s ref=%s — ignoring",
                customer_id, credential_ref,
            )
            return {}
        if not isinstance(settings, dict):
            logger.warning(
                "Tool settings for customer=%s ref=%s are not a JSON object — ignoring",
                customer_id, credential_ref,
            )
            return {}
        return {str(k): v for k, v in settings.items()}

    def _fetch(self, customer_id: str, credential_ref: str) -> tuple[StoredKey, dict]:
        """One GetItem per (customer, ref) per resolver lifetime, yielding
        (the decrypted key, plain settings). Settings may exist without
        credentials (a platform-key customer tuning limits), so they are read
        before the no-credentials early return."""
        if not customer_id or not credential_ref:
            return StoredKey(credential_ref), {}
        cache_key = (customer_id, credential_ref)
        if cache_key in self._cache:
            return self._cache[cache_key]

        ddb, kms = self._clients()
        try:
            table = ddb.Table(TOOL_CREDS_TABLE_NAME)
            item = table.get_item(
                Key={"customerId": customer_id, "toolType": credential_ref}
            ).get("Item") or {}
        except Exception:
            logger.exception(
                "Failed to fetch tool credentials for customer=%s ref=%s",
                customer_id, credential_ref,
            )
            raise

        settings = self._parse_settings(item.get("settings"), customer_id, credential_ref)

        encrypted = item.get("credentials")
        if not encrypted:
            logger.info(
                "No stored tool credentials for customer=%s ref=%s", customer_id, credential_ref
            )
            self._cache[cache_key] = (StoredKey(credential_ref), settings)
            return self._cache[cache_key]

        sealed = encrypted.startswith(SEALED_PREFIX)
        try:
            if sealed:
                values = json.loads(_open_sealed(encrypted, customer_id, credential_ref, kms))
            else:
                values = json.loads(kms_decrypt(encrypted, kms))
        except Exception:
            logger.exception(
                "Failed to %s tool credentials for customer=%s ref=%s",
                "open sealed" if sealed else "KMS-decrypt", customer_id, credential_ref,
            )
            raise

        if not isinstance(values, dict):
            logger.error(
                "Stored tool credentials for customer=%s ref=%s are not a JSON object",
                customer_id, credential_ref,
            )
            values = {}

        # Values are strings on the Kotlin side (Map<String,String>); normalize
        # defensively so a tool can rely on .get() returning a string or None.
        values = {str(k): v for k, v in values.items()}
        if credential_ref in BUILT_IN_ADDRESSES:
            key = StoredKey(credential_ref, values, [BUILT_IN_ADDRESSES[credential_ref]])
        else:
            bound = _is_every_key_listed(table)
            addresses = _listed_addresses(item, encrypted)
            if addresses is None and bound:
                addresses = []
            key = StoredKey(credential_ref, values, addresses, any_place=not bound)
        self._cache[cache_key] = (key, settings)
        return self._cache[cache_key]

    def credentials(self, customer_id: str, credential_ref: str) -> StoredKey:
        """The customer's key for `credential_ref`, falsy when the customer has
        stored none.

        A missing credential is NOT an error: tools degrade to a message the
        model can act on (see WebSearchTool.run), so an unconfigured tool never
        aborts a turn. Fetch/decrypt failures DO raise — those are real faults
        and the executor records them per call.
        """
        return self._fetch(customer_id, credential_ref)[0]

    def resolve(self, customer_id: str, refs: Iterable[str]) -> dict[str, StoredKey]:
        """{credential_ref: key} for each requested ref. Blocking; call via
        asyncio.to_thread from async code."""
        return {ref: self.credentials(customer_id, ref) for ref in refs if ref}

    def resolve_with_settings(
        self, customer_id: str, refs: Iterable[str]
    ) -> tuple[dict[str, StoredKey], dict[str, dict]]:
        """({ref: key}, {ref: plain settings}) for each requested
        ref, from the same single GetItem per ref. Blocking; call via
        asyncio.to_thread from async code."""
        creds: dict[str, StoredKey] = {}
        settings: dict[str, dict] = {}
        for ref in refs:
            if not ref:
                continue
            creds[ref], settings[ref] = self._fetch(customer_id, ref)
        return creds, settings


# --- Module-level accessor used by the graph nodes -------------------------------
#
# boto3 clients are reused process-wide (creating them is expensive; they hold no
# secrets). Plaintext is shared across runs only through the secrets cache,
# keyed by the stored ciphertext, so a rotated credential is picked up by the
# next run.

_shared_ddb = None
_shared_kms = None


def _shared_clients():
    global _shared_ddb, _shared_kms
    if _shared_ddb is None or _shared_kms is None:
        region = os.getenv("AWS_REGION", "us-east-1")
        _shared_ddb = boto3.resource("dynamodb", region_name=region)
        _shared_kms = boto3.client("kms", region_name=region)
    return _shared_ddb, _shared_kms


# TODO: fetch through the Kotlin server's internal API instead of talking to
# DynamoDB/KMS directly, so the retrieval-server holds no AWS credentials at all
# (the same cutover graph/credentials.py notes for LLM vendor keys).
def make_resolver() -> ToolCredentialResolver:
    """A fresh per-run resolver over the process-wide boto3 clients."""
    ddb, kms = _shared_clients()
    return ToolCredentialResolver(dynamodb_resource=ddb, kms_client=kms)


def resolve_tool_credentials(customer_id: str, refs: Iterable[str]) -> dict[str, StoredKey]:
    """Fetch + decrypt `refs` for one customer as {ref: key}. Blocking — call
    it via asyncio.to_thread from the event loop."""
    if (port := ports.installed("credentials")) is not None:
        return port.tools(customer_id, refs)
    return make_resolver().resolve(customer_id, refs)


def resolve_tool_credentials_and_settings(
    customer_id: str, refs: Iterable[str]
) -> tuple[dict[str, StoredKey], dict[str, dict]]:
    """Fetch `refs` for one customer as ({ref: key}, {ref: plain settings})
    in a single pass. Blocking — call via asyncio.to_thread."""
    if (port := ports.installed("credentials")) is not None:
        return port.tools(customer_id, refs), {}
    return make_resolver().resolve_with_settings(customer_id, refs)


def secrets_accessor(resolved: dict[str, StoredKey]):
    """Wrap an already-resolved {ref: key} map as the callable ToolContext
    expects, so tools never trigger I/O themselves."""

    def secrets(credential_ref: Optional[str], url: str, request: dict) -> dict:
        key = resolved.get(credential_ref) if credential_ref else None
        return key.values_for(url, request) if key else {}

    return secrets
