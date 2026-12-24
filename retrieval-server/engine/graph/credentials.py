"""
Resolve a customer's LLM API credentials at call time from DynamoDB, so secrets
never travel in graph state (and therefore can never land in a checkpoint once
durable runs exist — see DURABLE_AGENTS_DBOS_PLAN.md §5.5).

Storage mirrors the Kotlin proxy's `CustomerVendorApiKeys` table:
  PK = customerId
  SK = aiVendor  — the stored vendor name: legacy vendors are the uppercase
                   OPENAI / CLAUDE / GEMINI; every other (BYOK) vendor is its
                   lowercase LiteLLM provider id (e.g. "groq", "xai").
  apiKey         — the API key, base64-encoded KMS ciphertext, or a key sealed
                   on the device that typed it ("sealed:v1:…", opened under the
                   row's AAD by encoding_library.utils.sealed_keys; UA-635).

Decryption goes through encoding_library.utils.secrets_cache.kms_decrypt, the
process-wide cache shared with the Zilliz and embedding-key reads: one KMS
Decrypt per stored ciphertext per TTL per process, not one per run. The CMK id
is embedded in the ciphertext blob, so no key id is passed.

The returned dict uses the `{provider}_api_key` shape that
graph.llm_factory.get_llm reads (e.g. {"anthropic_api_key": "..."}).

NOTE: this module is not wired into the graph yet. The cutover — resolving
creds here instead of from state["llm_credentials"], and dropping that field
from RetrievalState — happens alongside the durable /runs work (P1c), when the
retrieval-server's IAM grant (dynamodb:GetItem on CustomerVendorApiKeys +
kms:Decrypt) can be confirmed and the path smoke-tested end to end.

PAYGO: resolve_credentials, the last resort after request credentials and the
platform key the proxy named (platform_key_credentials), runs a customer
whose profile says PAYGO (or an admin-panel account) and who stored no key
for the provider on an LLM platform key of their tier from this process's
pool (encoding_library.utils.platform_keys: in memory, no DynamoDB or KMS per
call). A key locked to a model runs that model. A PAYGO FREE customer at a
FREE cap is refused (LimitReached) before any key is picked, and a call no
platform key serves gets NoPlatformKey; both carry the proxy's server message
codes. BYOK and unclassified customers cost one cached profile read (60 s)
and never touch the pool.
"""
import logging
import os
import threading
import time
from datetime import datetime, timezone
from typing import Optional

from encoding_library.observability import count
from encoding_library.utils import paygo, sealed_keys
from encoding_library.utils.platform_keys import KIND_LLM, default_pool
from encoding_library.utils.secrets_cache import customer_key_context, kms_decrypt, platform_key_context
import ports
from ports.cloud.lazy import boto3

logger = logging.getLogger(__name__)

# Table holding per-customer vendor API keys. Overridable for tests/other envs;
# defaults to the proxy's table name.
CREDS_TABLE_NAME = os.environ.get("CUSTOMER_API_KEY_TABLE", "CustomerVendorApiKeys")

# The proxy's platform keys (PK keyId). A chat turn of a PAYGO customer without
# a key of their own carries the id of the one the proxy picked.
PLATFORM_KEYS_TABLE_NAME = os.environ.get("SYSTEM_API_KEYS_TABLE", "SystemApiKeys")
# How long a platform key's row is reused before it is read again: an admin's
# change (retire, invalid) reaches running turns within this time.
_PLATFORM_KEY_TTL_SEC = 60.0
_PLATFORM_KEY_CACHE_MAX = 256
_PLATFORM_KEY_USABLE = {"ACTIVE", "RETIRING"}

# Legacy vendors keep uppercase names as their DynamoDB sort key; every other
# provider is stored under its lowercase LiteLLM id. This mirrors AIVendor.of()
# in the Kotlin proxy, which is the single source of truth for the mapping.
_LEGACY_PROVIDER_TO_VENDOR = {
    "openai": "OPENAI",
    "anthropic": "CLAUDE",
    "gemini": "GEMINI",
}


_VENDOR_TO_PROVIDER = {v: k for k, v in _LEGACY_PROVIDER_TO_VENDOR.items()}

# How each provider is named to people (tool errors, the activity log).
_PROVIDER_LABELS = {
    "openai": "OpenAI", "anthropic": "Anthropic", "gemini": "Google", "xai": "xAI",
    "mistral": "Mistral", "groq": "Groq", "deepseek": "DeepSeek", "cohere": "Cohere",
    "perplexity": "Perplexity", "together_ai": "Together AI", "fireworks_ai": "Fireworks AI",
    "moonshot": "Moonshot",
}


def provider_for_vendor(vendor: str) -> str:
    """The llm_provider id for a vendor named either way: the proxy's stored
    name (OPENAI, CLAUDE, GEMINI, xai, …) or a provider id (openai, anthropic, …)."""
    v = (vendor or "").strip()
    return _VENDOR_TO_PROVIDER.get(v.upper(), v.lower())


def provider_label(provider: str) -> str:
    return _PROVIDER_LABELS.get(provider, provider)


def stored_vendor_key(provider: str) -> str:
    """Map an LLM provider id (as carried in llm_provider) to its stored
    CustomerVendorApiKeys sort key."""
    p = (provider or "").lower()
    return _LEGACY_PROVIDER_TO_VENDOR.get(p, p)


class CredentialResolver:
    """
    Per-run resolver for customer LLM credentials.

    Create ONE instance per graph run and reuse it across nodes: the first
    lookup per provider reads DynamoDB and the instance keeps that key for its
    lifetime, so the run works from a snapshot — a key rotated mid-run does not
    change under it, and a looping graph does one DynamoDB read per provider,
    not one per node. The decrypt itself reads through the process-wide
    secrets cache, so a new run with an unchanged key makes no KMS call. The
    instance (and its decrypted secrets) lives only for the run and must never
    be placed in graph state or a DBOS workflow input/step output — all of
    those get checkpointed to Postgres.
    """

    def __init__(self, dynamodb_resource=None, kms_client=None):
        self._ddb = dynamodb_resource
        self._kms = kms_client
        # (customer_id, stored_vendor_key) -> decrypted key or None (miss cached too)
        self._cache: dict[tuple[str, str], Optional[str]] = {}

    def _clients(self):
        if self._ddb is None or self._kms is None:
            region = os.getenv("AWS_REGION", "us-east-1")
            if self._ddb is None:
                self._ddb = boto3.resource("dynamodb", region_name=region)
            if self._kms is None:
                self._kms = boto3.client("kms", region_name=region)
        return self._ddb, self._kms

    def api_key(self, customer_id: str, provider: str) -> Optional[str]:
        """The customer's decrypted API key for `provider`, or None if unset."""
        vendor_key = stored_vendor_key(provider)
        cache_key = (customer_id, vendor_key)
        if cache_key in self._cache:
            return self._cache[cache_key]

        ddb, kms = self._clients()
        try:
            table = ddb.Table(CREDS_TABLE_NAME)
            item = table.get_item(Key={"customerId": customer_id, "aiVendor": vendor_key}).get("Item")
        except Exception:
            logger.exception(
                "Failed to fetch API key for customer=%s vendor=%s", customer_id, vendor_key
            )
            raise

        encrypted = item.get("apiKey") if item else None
        if not encrypted:
            logger.warning("No stored API key for customer=%s vendor=%s", customer_id, vendor_key)
            self._cache[cache_key] = None
            return None

        try:
            plaintext = _decrypt_stored_key(encrypted, customer_id, vendor_key, kms)
        except Exception:
            logger.exception(
                "Failed to %s API key for customer=%s vendor=%s",
                "open sealed" if sealed_keys.is_sealed(encrypted) else "KMS-decrypt", customer_id, vendor_key,
            )
            raise

        self._cache[cache_key] = plaintext
        return plaintext

    def credentials(self, customer_id: str, provider: str) -> dict:
        """The {f'{provider}_api_key': key} dict get_llm expects; empty when no
        key is stored for the customer/provider."""
        key = self.api_key(customer_id, provider)
        return {f"{provider}_api_key": key} if key else {}


class PooledCredentials(dict):
    """The {f'{provider}_api_key': key} dict get_llm expects, for a platform
    key this process's pool picked: `platform_key_id` names it and `model` is
    its locked model (which the call must run) or None. The caller records
    the call on the key and reacts to the vendor's 401 and 429; a key the
    proxy named is the proxy's to do both. Its repr never shows the key."""

    def __init__(self, values: dict, platform_key_id: str, model: Optional[str] = None):
        super().__init__(values)
        self.platform_key_id = platform_key_id
        self.model = model

    def __repr__(self) -> str:
        return f"PooledCredentials(providers={sorted(self)}, platform_key_id={self.platform_key_id}, model={self.model})"

    __str__ = __repr__


# --- Module-level accessor used by the graph nodes -------------------------------
#
# boto3 clients are reused process-wide (creating them is expensive; they hold no
# secrets). Plaintext is shared across calls only through the secrets cache,
# keyed by the stored ciphertext, so a rotated key is picked up on the next
# call.

_shared_ddb = None
_shared_kms = None


def _shared_clients():
    global _shared_ddb, _shared_kms
    if _shared_ddb is None or _shared_kms is None:
        region = os.getenv("AWS_REGION", "us-east-1")
        _shared_ddb = boto3.resource("dynamodb", region_name=region)
        _shared_kms = boto3.client("kms", region_name=region)
    return _shared_ddb, _shared_kms

#TODO fetch from kotlin server internal API
def resolve_credentials(customer_id: str, provider: str) -> dict:
    """Fetch + decrypt the customer's credentials for `provider` from DynamoDB,
    as the {f'{provider}_api_key': key} dict get_llm expects (empty if unset).
    Uses process-wide boto3 clients; the decrypt reads through the secrets
    cache.

    For a PAYGO or admin-panel account (see the module docstring): the FREE
    cap check first, then their own key, else a platform key of their tier
    from the pool as PooledCredentials, else NoPlatformKey. While PAYGO is
    off every customer is unclassified (paygo.account_of reads nothing):
    their own key only."""
    if (port := ports.installed("credentials")) is not None:
        return port.llm(customer_id, provider)
    account = paygo.account_of(customer_id)
    tier = account.platform_tier
    if tier is not None:
        paygo.require_within_caps(customer_id, account)
    ddb, kms = _shared_clients()
    own = CredentialResolver(dynamodb_resource=ddb, kms_client=kms).credentials(customer_id, provider)
    if own or tier is None:
        return own
    selection = default_pool().select(KIND_LLM, provider, tier, None, any_model=True)
    if selection is None:
        logger.warning("No %s platform key for customer=%s (tier %s)", provider, customer_id, tier)
        raise paygo.NoPlatformKey(provider)
    return PooledCredentials(
        {f"{provider}_api_key": selection.api_key}, platform_key_id=selection.key_id, model=selection.locked_model,
    )


def credentials_for(state) -> dict:
    """
    Credentials for the current graph run, resolved here by id on every path:
    the platform key the turn runs on (state["platform_key_id"]), else the
    customer's own key from DynamoDB by customer_id. A key the request body
    carried (state["llm_credentials"], the older /retrieve contract) is only
    the last resort while the proxy still sends one, and is counted so the
    rollout can see when it no longer does (UA-506, UA-509).
    """
    provider = state["llm_provider"]
    if (port := ports.installed("credentials")) is not None:
        return port.llm(state["customer_id"], provider, state.get("platform_key_id"))
    body = state.get("llm_credentials") or {}
    body_key = body.get(f"{provider}_api_key")
    if body_key:
        count("body_key_received_total", source="graph", vendor=provider)
    try:
        resolved = platform_key_credentials(state.get("platform_key_id"), provider) or resolve_credentials(
            state["customer_id"], provider
        )
    except Exception:
        if not body_key:
            raise
        logger.exception("Resolving the %s key for customer=%s failed; the request's own key runs this turn",
                         provider, state.get("customer_id"))
        resolved = {}
    if resolved:
        return resolved
    if body_key:
        count("body_key_used_total", source="graph", vendor=provider)
        return body
    return resolved


STAGED_SUFFIX = "#PENDING"


def stored_customer_key(customer_id: str, stored_vendor: str, staged: bool = False) -> Optional[str]:
    """The plaintext of the customer's key under the exact sort key the proxy
    wrote (`stored_vendor`, e.g. OPENAI, CLAUDE, VOYAGE), or of the staging
    item the proxy writes before a key is validated (`stored_vendor#PENDING`,
    UA-507). None when there is no such item."""
    ddb, kms = _shared_clients()
    sort_key = f"{stored_vendor}{STAGED_SUFFIX}" if staged else stored_vendor
    item = ddb.Table(CREDS_TABLE_NAME).get_item(
        Key={"customerId": customer_id, "aiVendor": sort_key}, ConsistentRead=True,
    ).get("Item")
    encrypted = item.get("apiKey") if item else None
    return _decrypt_stored_key(encrypted, customer_id, stored_vendor, kms) if encrypted else None


def _decrypt_stored_key(stored: str, customer_id: str, vendor: str, kms) -> str:
    """A CustomerVendorApiKeys.apiKey value as plaintext: sealed on the device
    (UA-635, opened under the row's AAD) or the proxy's KMS ciphertext (under
    the row's context, UA-510). The staging suffix is no part of either."""
    context = customer_key_context(customer_id, vendor)
    if sealed_keys.is_sealed(stored):
        return sealed_keys.open_sealed(stored, sealed_keys.vendor_key_aad(customer_id, vendor), kms, context)
    return kms_decrypt(stored, kms, context=context)


def platform_key_plaintext(key_id: str, provider: str) -> Optional[str]:
    """The plaintext of the platform key `key_id` of `provider` whatever its
    status: the admin's check of a key just stored as STANDBY (UA-507) or a
    re-check of an INVALID one. LLM and EMBEDDING kinds only. None when there
    is no such row or it serves another vendor."""
    row = _platform_key_row(key_id)
    if not row or row.get("kind") not in ("LLM", "EMBEDDING") or row.get("aiVendor") != provider:
        return None
    _, kms = _shared_clients()
    if not row.get("encryptedKey"):
        return None
    return kms_decrypt(row["encryptedKey"], kms, context=platform_key_context(key_id))


def resolve_api_key(
    provider: str, customer_id: Optional[str], platform_key_id: Optional[str],
    body_api_key: Optional[str] = None, *, source: str, kind: str = "LLM",
) -> Optional[str]:
    """The plaintext key a one-off vendor call (model metadata, embedding
    probe, voice) runs on: the platform key by id, else the customer's own
    key for `provider` (`kind` LLM from CustomerVendorApiKeys, EMBEDDING via
    the encoding library), else the key the request body carried, which is
    counted under `source` while the proxy still sends one. None when there
    is none."""
    if (port := ports.installed("credentials")) is not None:
        return port.api_key(customer_id, provider)
    if body_api_key:
        count("body_key_received_total", source=source, vendor=provider)
    if platform_key_id:
        from_platform = platform_key_credentials(platform_key_id, provider, kind=kind)
        key = next(iter(from_platform.values()), None)
        if key:
            return key
    if customer_id:
        try:
            if kind == "EMBEDDING":
                from encoding_library.utils import vendor_keys
                vendor = vendor_keys._PROVIDER_TO_VENDOR.get(provider)
                own = vendor_keys._get_decrypted_key(customer_id, vendor) if vendor else None
            else:
                ddb, kms = _shared_clients()
                own = CredentialResolver(dynamodb_resource=ddb, kms_client=kms).api_key(customer_id, provider)
        except Exception:
            if not body_api_key:
                raise
            logger.exception("Resolving the %s %s key for customer=%s failed", provider, kind, customer_id)
            own = None
        if own:
            return own
    if body_api_key:
        count("body_key_used_total", source=source, vendor=provider)
    return body_api_key or None


_platform_key_rows: dict[str, tuple[float, Optional[dict]]] = {}
_platform_key_lock = threading.Lock()


def _platform_key_row(key_id: str) -> Optional[dict]:
    """The SystemApiKeys row of `key_id` (kind, vendor, status, ciphertext,
    retireAt): one GetItem on keyId per key per _PLATFORM_KEY_TTL_SEC per
    process, a missing row cached too."""
    now = time.monotonic()
    with _platform_key_lock:
        hit = _platform_key_rows.get(key_id)
        if hit and now - hit[0] < _PLATFORM_KEY_TTL_SEC:
            return hit[1]
    ddb, _ = _shared_clients()
    item = ddb.Table(PLATFORM_KEYS_TABLE_NAME).get_item(
        Key={"keyId": key_id},
        ProjectionExpression="#kind, aiVendor, #status, encryptedKey, retireAt",
        ExpressionAttributeNames={"#kind": "kind", "#status": "status"},
    ).get("Item")
    with _platform_key_lock:
        if len(_platform_key_rows) >= _PLATFORM_KEY_CACHE_MAX:
            _platform_key_rows.clear()
        _platform_key_rows[key_id] = (now, item)
    return item


def _retired(retire_at) -> bool:
    if not retire_at:
        return False
    try:
        when = datetime.fromisoformat(str(retire_at).replace("Z", "+00:00"))
    except ValueError:
        return False
    return when <= datetime.now(timezone.utc)


def platform_key_credentials(key_id: Optional[str], provider: str, kind: str = "LLM") -> dict:
    """The {f'{provider}_api_key': key} dict of the platform key `key_id`, or
    empty when there is none, it is of another `kind` or serves another
    vendor, or it no longer serves traffic (not ACTIVE or RETIRING, or past
    its retirement). The decrypt reads through the secrets cache: one KMS
    call per ciphertext per process. A read that fails logs and comes back
    empty, so the call falls back to the customer's own credentials."""
    if not key_id:
        return {}
    try:
        row = _platform_key_row(key_id)
    except Exception:
        logger.exception("Failed to read platform key %s", key_id)
        return {}
    if not row or row.get("kind") != kind or row.get("aiVendor") != provider:
        return {}
    if row.get("status") not in _PLATFORM_KEY_USABLE or (
        row.get("status") == "RETIRING" and _retired(row.get("retireAt"))
    ):
        logger.warning("Platform key %s is %s; not used", key_id, row.get("status"))
        return {}
    _, kms = _shared_clients()
    try:
        plaintext = kms_decrypt(row["encryptedKey"], kms, context=platform_key_context(key_id))
    except Exception:
        logger.exception("Failed to KMS-decrypt platform key %s", key_id)
        return {}
    return {f"{provider}_api_key": plaintext} if plaintext else {}
