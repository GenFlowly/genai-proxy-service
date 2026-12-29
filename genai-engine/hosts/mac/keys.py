"""Vendor keys as This Mac (I-9 rules 2 and 3, UA-615): the page's Settings
save LLM, embedding, vector DB and web-search keys through the proxy's routes.

A key's value goes straight to Electron's vault over the host socket (the keys
port, README "Keys") and is never written, logged or kept here: the sidecar
holds it only for the one call that hands it on. A new key is staged first,
checked with its vendor through the gateway on the staged slot, and promoted
only when the vendor takes it, as the proxy stages and promotes. The engine's
store keeps each key's name, vendor, `updatedAt`, `setOn` and its settings
(the `VendorKeys` table); the vault is the truth for whether a key exists.

Vault names: `llm/<vendor>` for chat keys (openai, anthropic, google, xai,
...), `embedding/voyage` and `embedding/huggingface`, `vectordb/<vendor>`,
`search/tavily`. An OpenAI key serves chat and embeddings, as in the cloud.
"""
import asyncio
import datetime
import logging
import socket
import threading
import time
from typing import Optional

from fastapi import APIRouter, Request
from fastapi.responses import JSONResponse, Response

from hosts.mac.identity import identity_of

logger = logging.getLogger(__name__)

router = APIRouter(prefix="/api/v1")

NAMESPACES = ("llm", "embedding", "vectordb", "search")
TABLE = "VendorKeys"
_LEGACY = {"OPENAI": "openai", "CLAUDE": "anthropic", "GEMINI": "google"}
_WEB_NAMES = {v: k for k, v in _LEGACY.items()}
_PROVIDERS = {"gemini": "google", "claude": "anthropic"}
LEGACY_VENDORS = ("OPENAI", "CLAUDE", "GEMINI")
EMBEDDING_VENDORS = ("OPENAI", "VOYAGE", "HUGGINGFACE")
WEB_SEARCH_TOOL_TYPE = "WEB_SEARCH"
WEB_SEARCH_VENDOR = "tavily"
_STATUS_VALID = "API key is valid"
_STATUS_INVALID = "API key is not valid"
_STATUS_NOT_SET = "API Key is not set"
_THINKING_LEVELS = {"none", "low", "medium", "high"}
_CACHE_SEC = 2.0
_MAX_KEY = 16 * 1024
# fn(partition) after an embedding key is stored or removed on this Mac (the OpenAI chat key counts):
# the account's embedding model may have changed with it (hosts/mac/sync/embedding.py).
embedding_key_listeners: list = []


def _embedding_key_changed(partition: str, namespace: str, vendor: str) -> None:
    if namespace != "embedding" and (namespace, vendor) != ("llm", "openai"):
        return
    for listener in list(embedding_key_listeners):
        try:
            listener(partition)
        except Exception:
            logger.warning("An embedding key listener failed", exc_info=True)


def message(status: int, code: str, **params) -> JSONResponse:
    return JSONResponse({"code": code, **({"params": {k: str(v) for k, v in params.items()}} if params else {})},
                        status_code=status)


def now_iso() -> str:
    return datetime.datetime.now(datetime.timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def gateway_vendor(ai_vendor: str) -> Optional[str]:
    """The gateway's vendor for the page's name of an LLM vendor (OPENAI,
    CLAUDE, GEMINI or a provider id), or None when the Mac can't reach it."""
    from ports.gateway import VENDORS

    if not isinstance(ai_vendor, str) or not ai_vendor.strip():
        return None
    name = _LEGACY.get(ai_vendor.strip().upper()) or _PROVIDERS.get(ai_vendor.strip().lower()) or ai_vendor.strip().lower()
    return name if name in VENDORS and name not in ("voyage", "tavily") else None


def web_name(vendor: str) -> str:
    return _WEB_NAMES.get(vendor, vendor)


def provider_vendor(provider: str) -> Optional[str]:
    """The gateway's vendor for an engine provider id (openai, anthropic, gemini, ...)."""
    return gateway_vendor(provider or "")


# --- the vault, over the host socket ------------------------------------------

_cache: dict[str, tuple[float, frozenset]] = {}
_cache_lock = threading.Lock()


def _forget(partition: str) -> None:
    with _cache_lock:
        _cache.pop(partition, None)


def _names(body) -> frozenset:
    keys = (body or {}).get("keys") if isinstance(body, dict) else None
    return frozenset((k["namespace"], k["vendor"]) for k in keys or []
                     if isinstance(k, dict) and isinstance(k.get("namespace"), str) and isinstance(k.get("vendor"), str))


def stored(partition: str) -> frozenset:
    """(namespace, vendor) of every key the vault holds for the partition. A
    blocking call, for steps that run in a thread; a failed call is no keys."""
    return _listed(partition) or frozenset()


def _listed(partition: str) -> Optional[frozenset]:
    """None when the vault gave no answer."""
    with _cache_lock:
        hit = _cache.get(partition)
        if hit and time.monotonic() - hit[0] < _CACHE_SEC:
            return hit[1]
    from hosts.mac import hostclient

    try:
        with hostclient.host().client(timeout=5.0, partition=partition) as client:
            response = client.get("/host/keys")
            response.raise_for_status()
            names = _names(response.json())
    except Exception as e:
        logger.warning("Could not list this Mac's keys (%s)", type(e).__name__)
        return None
    with _cache_lock:
        _cache[partition] = (time.monotonic(), names)
    return names


async def stored_async(partition: str) -> frozenset:
    return await asyncio.to_thread(stored, partition)


def has(partition: str, namespace: str, vendor: str) -> bool:
    return _is_in(stored(partition), namespace, vendor)


def held(partition: str, namespace: str, vendor: str) -> Optional[bool]:
    """Like `has`; None when the vault gave no answer."""
    names = _listed(partition)
    return None if names is None else _is_in(names, namespace, vendor)


def _is_in(names: frozenset, namespace: str, vendor: str) -> bool:
    """An OpenAI chat key embeds too."""
    return (namespace, vendor) in names or (namespace, vendor) == ("embedding", "openai") and ("llm", "openai") in names


def has_provider_key(partition: str, provider: str) -> bool:
    vendor = provider_vendor(provider)
    return bool(vendor) and has(partition, "llm", vendor)


def any_llm_key(partition: str) -> bool:
    return any(ns == "llm" for ns, _ in stored(partition))


async def _host_call(partition: str, method: str, path: str, json_body=None):
    from hosts.mac import hostclient

    async with hostclient.host().async_client(timeout=10.0, partition=partition) as client:
        response = await client.request(method, path, json=json_body)
    _forget(partition)
    response.raise_for_status()
    return response.json()


async def vault_put(partition: str, namespace: str, vendor: str, value: str, *, staged: bool = False) -> None:
    await _host_call(partition, "PUT", f"/host/keys/{namespace}/{vendor}", {"value": value, "staged": staged})


async def vault_promote(partition: str, namespace: str, vendor: str) -> bool:
    return bool((await _host_call(partition, "POST", f"/host/keys/{namespace}/{vendor}/promote")).get("promoted"))


async def vault_delete(partition: str, namespace: str, vendor: str, *, staged: bool = False) -> None:
    await _host_call(partition, "DELETE", f"/host/keys/{namespace}/{vendor}" + ("?staged=1" if staged else ""))


# --- the names and settings in the engine's store ------------------------------

def _storage():
    import ports

    return ports.installed("storage")


def _key_name(namespace: str, vendor: str) -> str:
    return f"{namespace}/{vendor}"


def meta(partition: str, namespace: str, vendor: str) -> dict:
    return _storage().get_item(partition, TABLE, {"keyName": _key_name(namespace, vendor)}) or {}


def _write_meta(partition: str, namespace: str, vendor: str, **fields) -> dict:
    row = {**meta(partition, namespace, vendor), "keyName": _key_name(namespace, vendor), "namespace": namespace,
           "vendor": vendor, **fields}
    _storage().put_item(partition, TABLE, row)
    return row


def _drop_meta(partition: str, namespace: str, vendor: str) -> None:
    _storage().delete_item(partition, TABLE, {"keyName": _key_name(namespace, vendor)})


def device_name() -> str:
    return socket.gethostname().removesuffix(".local") or "This Mac"


async def keep(partition: str, namespace: str, vendor: str, value: str, *, check: bool = True,
               **fields) -> str:
    """Stages the value, checks it with the vendor when `check`, and promotes
    it: "valid", "rejected" or "unavailable". A refused key leaves the key in
    use as it was."""
    from hosts.mac import models

    await vault_put(partition, namespace, vendor, value, staged=True)
    try:
        verdict = await models.check_key(partition, namespace, vendor, staged=True) if check else "valid"
    except Exception as e:
        logger.warning("The %s key could not be checked (%s)", vendor, type(e).__name__)
        verdict = "unavailable"
    if verdict != "valid":
        await vault_delete(partition, namespace, vendor, staged=True)
        return verdict
    await vault_promote(partition, namespace, vendor)
    await asyncio.to_thread(_write_meta, partition, namespace, vendor, updatedAt=now_iso(), setOn=device_name(),
                            **fields)
    _embedding_key_changed(partition, namespace, vendor)
    return verdict


def default_model(vendor: str) -> Optional[str]:
    """The model a vendor's key starts on: the engine's default for it, else
    the first of its catalog, which is what the page's switch picks."""
    from graph.llm_factory import _DEFAULTS
    from hosts.mac import models

    catalog = models.catalog_id(vendor)
    return _DEFAULTS.get(catalog) or next(iter(models._chat_models(catalog)), None)


def select_on_first_key(partition: str, vendor: str, ai_vendor: str) -> None:
    """A vendor's first key switches it on: its default model is selected and
    it takes the next place in the failover order, mirrored into the profile's
    preferredModels as a Settings save would be. The cloud ranks keys by
    priority, then by the one added first (getPrimaryProvider), so the first
    vendor stays primary when a second is added; a vendor set up before keeps
    its model and place, and a model the profile already prefers is kept."""
    from hosts.mac import onboard

    row = meta(partition, "llm", vendor)
    if row.get("selectedModel"):
        return
    preferred = next((m.get("model") for m in onboard.preferences(partition).get("preferredModels") or []
                      if isinstance(m, dict) and m.get("aiVendor") == ai_vendor and m.get("model")), None)
    model = preferred or default_model(vendor)
    if not model:
        return
    taken = [meta(partition, "llm", other).get("priority") or 0 for ns, other in stored(partition)
             if ns == "llm" and other != vendor]
    _write_meta(partition, "llm", vendor, aiVendor=ai_vendor, selectedModel=model,
                priority=row.get("priority") or max(taken, default=0) + 1)
    if not preferred:
        onboard.mirror_preferred_model(partition, ai_vendor, model, None)


# --- the page's shapes ------------------------------------------------------------

def _refusal(verdict: str) -> str:
    return "KEY_VALIDATION_UNAVAILABLE" if verdict == "unavailable" else "KEY_REJECTED"


def api_key_status(partition: str, vendor: str, names: frozenset, ai_vendor: Optional[str] = None) -> dict:
    row = meta(partition, "llm", vendor)
    present = ("llm", vendor) in names
    return {
        "aiVendor": ai_vendor or row.get("aiVendor") or web_name(vendor),
        "isAPIKeyValid": present,
        "status": _STATUS_VALID if present else _STATUS_NOT_SET,
        "updateSuccessful": False,
        "selectedModel": row.get("selectedModel") if present else None,
        "priority": row.get("priority") if present else None,
        "thinkingLevel": row.get("thinkingLevel") if present else None,
    }


def api_key_statuses(partition: str) -> list[dict]:
    """The proxy's aiVendorAPIKeyStatusList: OPENAI, CLAUDE and GEMINI always,
    NOT_SET without a key, then every other vendor this Mac has a key for."""
    names = stored(partition)
    legacy = [api_key_status(partition, _LEGACY[v], names, v) for v in LEGACY_VENDORS]
    others = sorted(vendor for ns, vendor in names if ns == "llm" and vendor not in _WEB_NAMES)
    return legacy + [api_key_status(partition, vendor, names) for vendor in others]


def vector_db_statuses(partition: str) -> list[dict]:
    names = stored(partition)
    out = []
    for ns, vendor in sorted(names):
        if ns != "vectordb":
            continue
        row = meta(partition, ns, vendor)
        out.append({"vendor": row.get("webVendor") or vendor.upper(), "isConfigValid": True, "status": "PRESENT",
                    "updateSuccessful": False})
    return out


def _embedding_vault(vendor: str) -> Optional[tuple[str, str]]:
    return {"OPENAI": ("llm", "openai"), "VOYAGE": ("embedding", "voyage"),
            "HUGGINGFACE": ("embedding", "huggingface")}.get(vendor)


def embedding_status(partition: str, vendor: str, names: frozenset) -> dict:
    ns, name = _embedding_vault(vendor)
    present = (ns, name) in names
    return {"vendor": vendor, "isAPIKeyValid": present, "status": _STATUS_VALID if present else _STATUS_NOT_SET}


async def _body(request: Request) -> Optional[dict]:
    try:
        body = await request.json()
    except ValueError:
        return None
    return body if isinstance(body, dict) else None


def _clean_key(value) -> Optional[str]:
    if not isinstance(value, str):
        return None
    value = value.strip()
    return value if value and len(value) <= _MAX_KEY else None


@router.post("/store-api-key")
async def store_api_key(request: Request):
    ident = identity_of(request)
    body = await _body(request)
    if body is None:
        return message(400, "INVALID_REQUEST_FORMAT")
    ai_vendor = str(body.get("aiVendor") or "")
    vendor = gateway_vendor(ai_vendor)
    if vendor is None:
        return message(400, "KEY_VENDOR_UNKNOWN", vendor=ai_vendor)
    value = _clean_key(body.get("apiKey"))
    if value is None:
        return message(400, "INVALID_REQUEST_FORMAT")
    verdict = await keep(ident.partition, "llm", vendor, value, aiVendor=ai_vendor)
    logger.info("Key for %s on this Mac: %s", vendor, verdict)
    if verdict != "valid":
        return {"apiKeyStatus": {"aiVendor": ai_vendor, "isAPIKeyValid": False, "status": _STATUS_INVALID,
                                 "updateSuccessful": False, "code": _refusal(verdict)}}
    await asyncio.to_thread(select_on_first_key, ident.partition, vendor, ai_vendor)
    names = await stored_async(ident.partition)
    status = await asyncio.to_thread(api_key_status, ident.partition, vendor, names, ai_vendor)
    return {"apiKeyStatus": {**status, "updateSuccessful": True}}


@router.post("/store-vendor-config")
async def store_vendor_config(request: Request):
    """The model and failover priority internal generations (titles) use for a
    vendor, mirrored into preferredModels as the proxy does."""
    from hosts.mac import onboard

    ident = identity_of(request)
    body = await _body(request)
    if body is None:
        return message(400, "INVALID_REQUEST_FORMAT")
    ai_vendor = str(body.get("aiVendor") or "")
    vendor = gateway_vendor(ai_vendor)
    if vendor is None:
        return message(400, "KEY_VENDOR_UNKNOWN", vendor=ai_vendor)
    model = body.get("model")
    if not isinstance(model, str) or not model.strip():
        return message(400, "KEY_MODEL_BLANK")
    priority = body.get("priority")
    if not isinstance(priority, int) or isinstance(priority, bool) or priority < 1:
        return message(400, "KEY_PRIORITY_INVALID")
    thinking = body.get("thinkingLevel") or None
    if thinking is not None and thinking not in _THINKING_LEVELS:
        return message(400, "KEY_THINKING_LEVEL_INVALID")
    if not await asyncio.to_thread(has, ident.partition, "llm", vendor):
        return message(409, "KEY_VENDOR_KEY_MISSING", vendor=ai_vendor)

    def save():
        _write_meta(ident.partition, "llm", vendor, aiVendor=ai_vendor, selectedModel=model.strip(),
                    priority=priority, thinkingLevel=thinking)
        onboard.mirror_preferred_model(ident.partition, ai_vendor, model.strip(), thinking)

    await asyncio.to_thread(save)
    return {"status": "success"}


@router.get("/embedding-keys")
async def embedding_keys(request: Request):
    ident = identity_of(request)
    names = await stored_async(ident.partition)
    return {"statuses": [embedding_status(ident.partition, v, names) for v in EMBEDDING_VENDORS]}


@router.post("/store-embedding-key")
async def store_embedding_key(request: Request):
    ident = identity_of(request)
    body = await _body(request)
    if body is None:
        return message(400, "INVALID_REQUEST_FORMAT")
    vendor = str(body.get("vendor") or "").upper()
    where = _embedding_vault(vendor)
    if where is None:
        return message(400, "KEY_EMBEDDING_VENDOR_UNKNOWN")
    value = _clean_key(body.get("apiKey"))
    if value is None:
        return message(400, "INVALID_REQUEST_FORMAT")
    ns, name = where
    verdict = await keep(ident.partition, ns, name, value, check=vendor != "HUGGINGFACE",
                         **({"aiVendor": "OPENAI"} if vendor == "OPENAI" else {}))
    if verdict != "valid":
        return {"keyStatus": {"vendor": vendor, "isAPIKeyValid": False, "status": _STATUS_INVALID,
                              "updateSuccessful": False, "code": _refusal(verdict)}}
    return {"keyStatus": {"vendor": vendor, "isAPIKeyValid": True, "status": _STATUS_VALID, "updateSuccessful": True}}


@router.delete("/embedding-keys/{vendor}")
async def delete_embedding_key(vendor: str, request: Request):
    ident = identity_of(request)
    if vendor.upper() != "HUGGINGFACE":
        return message(400, "KEY_EMBEDDING_KEY_NOT_DELETABLE", vendor="HUGGINGFACE")
    await vault_delete(ident.partition, "embedding", "huggingface")
    await asyncio.to_thread(_drop_meta, ident.partition, "embedding", "huggingface")
    _embedding_key_changed(ident.partition, "embedding", "huggingface")
    return Response(status_code=204)


@router.post("/store-vector-db-config")
async def store_vector_db_config(request: Request):
    """The vector DB's token goes to the vault and its endpoint to the store.
    The Mac keeps its vectors in its own file; the account's vector DB is used
    once sync carries vectors there (phase 4), so nothing is checked here."""
    ident = identity_of(request)
    body = await _body(request)
    if body is None:
        return message(400, "INVALID_REQUEST_FORMAT")
    web_vendor = str(body.get("vendor") or "").strip()
    vendor = web_vendor.lower()
    endpoint = body.get("endpoint")
    token = _clean_key(body.get("token"))
    if not vendor.isidentifier() or not isinstance(endpoint, str) or not endpoint.startswith("https://") or not token:
        return message(400, "INVALID_REQUEST_FORMAT")
    await keep(ident.partition, "vectordb", vendor, token, check=False, endpoint=endpoint, webVendor=web_vendor)
    return {"configStatus": {"vendor": web_vendor, "isConfigValid": True, "status": "PRESENT", "updateSuccessful": True}}


# --- web search: the tool-credential routes' WEB_SEARCH branch -----------------------
# /tool-credentials* are the connectors' routes (UA-613); WEB_SEARCH's key is a
# vendor key here, so those routes hand its toolType to these three.

def is_web_search(tool_type) -> bool:
    return tool_type == WEB_SEARCH_TOOL_TYPE


def web_search_status(partition: str) -> Optional[dict]:
    """The WEB_SEARCH entry of GET /tool-credentials, or None without a key."""
    if ("search", WEB_SEARCH_VENDOR) not in stored(partition):
        return None
    row = meta(partition, "search", WEB_SEARCH_VENDOR)
    return {"toolType": WEB_SEARCH_TOOL_TYPE, "authType": row.get("authType") or "API_KEY", "connected": True,
            "connectedAt": row.get("updatedAt"), "settings": row.get("settings") or None}


async def store_web_search(partition: str, body: dict) -> JSONResponse | dict:
    """POST /tool-credentials for WEB_SEARCH: `credentials.api_key` to the
    vault, `settings` (the search limit) to the store."""
    credentials = body.get("credentials")
    settings = body.get("settings")
    if credentials is not None and not isinstance(credentials, dict):
        return message(400, "INVALID_REQUEST_FORMAT")
    if settings is not None and (not isinstance(settings, dict)
                                 or not all(isinstance(v, str) for v in settings.values())):
        return message(400, "INVALID_REQUEST_FORMAT")
    auth_type = body.get("authType") if isinstance(body.get("authType"), str) and body.get("authType") else "API_KEY"
    value = _clean_key((credentials or {}).get("api_key"))
    if value is None and settings is None:
        return message(400, "KEY_TOOL_CREDENTIALS_EMPTY")
    if value is not None:
        await keep(partition, "search", WEB_SEARCH_VENDOR, value, check=False, authType=auth_type,
                   **({"settings": settings} if settings is not None else {}))
    else:
        if ("search", WEB_SEARCH_VENDOR) not in await stored_async(partition):
            return message(409, "KEY_VENDOR_KEY_MISSING", vendor=WEB_SEARCH_TOOL_TYPE)
        await asyncio.to_thread(_write_meta, partition, "search", WEB_SEARCH_VENDOR, settings=settings)
    return {"toolCredentialStatus": await asyncio.to_thread(web_search_status, partition)}


async def delete_web_search(partition: str) -> None:
    await vault_delete(partition, "search", WEB_SEARCH_VENDOR)
    await asyncio.to_thread(_drop_meta, partition, "search", WEB_SEARCH_VENDOR)
