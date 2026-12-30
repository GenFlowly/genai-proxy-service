"""Models and providers as This Mac (UA-615): the model picker's lists and the
key check, in the proxy's shapes.

* GET /models?vendors=a,b: each vendor asked for, with its chat models from the
  bundled price map once this Mac has a key for it, as the cloud lists them
  (catalog, not the vendor's own list); none without a key.
* GET /providers: the BYOK catalog, the vendors the gateway reaches only.
* POST /validate-key {provider}: the stored key checked with its vendor.
* check_key: one cheap authenticated call through the gateway, on the key in
  use or the staged one. A vendor's 401 or 403 (Google's 400) is a refusal;
  anything that authenticates (2xx, 429) takes the key.
"""
import logging
from typing import Optional

from fastapi import APIRouter, Request

from hosts.mac import at_work, keys
from hosts.mac.identity import identity_of

logger = logging.getLogger(__name__)

router = APIRouter(prefix="/api/v1")

_DISPLAY_NAMES = {
    "openai": "OpenAI", "anthropic": "Anthropic", "gemini": "Google Gemini", "xai": "xAI", "mistral": "Mistral",
    "groq": "Groq", "deepseek": "DeepSeek", "cohere": "Cohere", "perplexity": "Perplexity",
    "together_ai": "Together AI", "fireworks_ai": "Fireworks AI", "nvidia_nim": "NVIDIA NIM",
}
_CATALOG_IDS = {"google": "gemini"}
_ANTHROPIC_VERSION = "2023-06-01"

# (method, vendor-relative path, JSON body or None) per gateway vendor.
_PROBES = {
    "openai": ("GET", "/v1/models", None),
    "anthropic": ("GET", "/v1/models?limit=1", None),
    "google": ("GET", "/v1beta/models?pageSize=1", None),
    "xai": ("GET", "/v1/models", None),
    "mistral": ("GET", "/v1/models", None),
    "deepseek": ("GET", "/v1/models", None),
    "together_ai": ("GET", "/v1/models", None),
    "nvidia_nim": ("GET", "/v1/models", None),
    "groq": ("GET", "/openai/v1/models", None),
    "fireworks_ai": ("GET", "/inference/v1/models", None),
    "cohere": ("GET", "/v1/models", None),
    "perplexity": ("POST", "/chat/completions",
                   {"model": "sonar", "messages": [{"role": "user", "content": "ping"}], "max_tokens": 1}),
    "voyage": ("POST", "/v1/embeddings", {"input": ["ping"], "model": "voyage-4"}),
}


def catalog_id(vendor: str) -> str:
    return _CATALOG_IDS.get(vendor, vendor)


def _chat_models(provider: str) -> list[str]:
    import litellm

    names = litellm.models_by_provider.get(provider) or set()
    return sorted({n.removeprefix(f"{provider}/") for n in names
                   if (litellm.model_cost.get(n) or {}).get("mode") in ("chat", None)})


def models_for(partition: str, ai_vendors: list[str]) -> list[dict]:
    names = keys.stored(partition)
    out = []
    for ai_vendor in ai_vendors:
        vendor = keys.gateway_vendor(ai_vendor)
        listed = _chat_models(catalog_id(vendor)) if vendor and ("llm", vendor) in names else []
        out.append({"aiVendor": ai_vendor, "modelsList": listed})
    return out


def _per_mtok(info: dict, key: str) -> Optional[float]:
    try:
        return round(float(info[key]) * 1_000_000, 6) if info.get(key) is not None else None
    except (TypeError, ValueError):
        return None


def _as_int(value) -> Optional[int]:
    try:
        return int(value) if value is not None else None
    except (TypeError, ValueError):
        return None


_catalog: Optional[dict] = None


def provider_catalog() -> dict:
    """The cloud's /providers shape (hosts/cloud/routes/providers.py), cut to
    the vendors the gateway reaches: LiteLLM's long tail is refused on the Mac."""
    global _catalog
    if _catalog is not None:
        return _catalog
    import litellm
    from graph.model_capabilities import caps_from_info
    from ports.gateway import VENDORS

    providers = []
    for vendor in sorted(v for v in VENDORS if v not in ("voyage", "tavily")):
        provider = catalog_id(vendor)
        models = []
        for name in _chat_models(provider):
            full = name if name in litellm.model_cost else f"{provider}/{name}"
            info = litellm.model_cost.get(full) or {}
            caps = caps_from_info(provider, full, info)
            models.append({
                "name": name, "supportsTools": bool(info.get("supports_function_calling", False)),
                "supportsPdfInput": caps.pdf_input, "supportsVision": caps.vision,
                "maxInputTokens": _as_int(info.get("max_input_tokens")),
                "maxOutputTokens": _as_int(info.get("max_output_tokens")),
                "inputCostPerMTok": _per_mtok(info, "input_cost_per_token"),
                "outputCostPerMTok": _per_mtok(info, "output_cost_per_token"),
                "cacheReadCostPerMTok": _per_mtok(info, "cache_read_input_token_cost"),
                "cacheWriteCostPerMTok": _per_mtok(info, "cache_creation_input_token_cost"),
                "inputAudioCostPerMTok": _per_mtok(info, "input_cost_per_audio_token"),
                "outputAudioCostPerMTok": _per_mtok(info, "output_cost_per_audio_token"),
                "cacheReadAudioCostPerMTok": _per_mtok(info, "cache_read_input_audio_token_cost"),
            })
        if models:
            providers.append({"id": provider, "displayName": _DISPLAY_NAMES.get(provider) or provider.title(),
                              "native": True, "models": models})
    providers.sort(key=lambda p: p["displayName"].lower())
    _catalog = {"providers": providers}
    return _catalog


async def check_key(partition: str, namespace: str, vendor: str, *, staged: bool = False) -> str:
    """"valid", "rejected" or "unavailable": the vendor's answer to one cheap
    call on the partition's key (the staged one when `staged`)."""
    import httpx

    import ports

    probe = _PROBES.get(vendor)
    if probe is None:
        return "valid"
    method, path, body = probe
    headers = {"authorization": "Bearer gateway"}
    if staged:
        headers["x-engine-key-slot"] = "staged"
    if vendor == "anthropic":
        headers["anthropic-version"] = _ANTHROPIC_VERSION
    from ports import partition as engine_partition

    try:
        with engine_partition.use(partition):
            async with ports.installed("gateway").async_http_client(vendor, timeout=15.0) as client:
                with at_work.current().waiting():
                    response = await client.request(method, path, json=body, headers=headers)
    except httpx.HTTPError as e:
        logger.info("Key check for %s could not reach the vendor (%s)", vendor, type(e).__name__)
        return "unavailable"
    status = response.status_code
    if 200 <= status < 300 or status == 429:
        return "valid"
    if status in (401, 403) or (status == 400 and vendor == "google"):
        try:
            code = response.json().get("code")
        except ValueError:
            code = None
        return "unavailable" if code in ("VENDOR_KEY_MISSING", "PARTITION_UNKNOWN") else "rejected"
    logger.info("Key check for %s answered %s", vendor, status)
    return "unavailable"


@router.get("/models")
async def list_models(request: Request, vendors: str = ""):
    import asyncio

    ident = identity_of(request)
    asked = [v.strip() for v in vendors.split(",") if v.strip()]
    return {"aiVendorModelList": await asyncio.to_thread(models_for, ident.partition, asked)}


@router.get("/providers")
async def list_providers(request: Request):
    import asyncio

    identity_of(request)
    return await asyncio.to_thread(provider_catalog)


@router.post("/validate-key")
async def validate_key(request: Request):
    ident = identity_of(request)
    try:
        body = await request.json()
    except ValueError:
        body = None
    provider = body.get("provider") if isinstance(body, dict) else None
    vendor = keys.provider_vendor(provider or "") or (provider if provider == "voyage" else None)
    if vendor is None:
        return keys.message(400, "KEY_VENDOR_UNKNOWN", vendor=provider or "")
    namespace = "embedding" if vendor == "voyage" else "llm"
    verdict = await check_key(ident.partition, namespace, vendor)
    return {"provider": provider, "valid": verdict == "valid",
            **({"error": keys._refusal(verdict)} if verdict != "valid" else {})}
