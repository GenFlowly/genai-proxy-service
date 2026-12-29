"""Per-model metadata (token limits + pricing) fetched live.

Unlike /models (LiteLLM catalog, no vendor calls), this endpoint talks to the
vendors' own model APIs with real API keys, so the result reflects what the
key can actually access — including models newer than the installed litellm.

Limit sources per provider:
  - anthropic: GET /v1/models exposes max_tokens (output cap) and
    max_input_tokens per model.
  - gemini:    ListModels exposes outputTokenLimit / inputTokenLimit.
  - openai:    GET /v1/models returns ids only; limits are filled in from
    the LiteLLM price map (max_output_tokens / max_input_tokens).

Pricing: no vendor model API exposes pricing, so it always comes from
LiteLLM's price map. The map is fetched live from GitHub (the same JSON
litellm bundles, but current — new model prices appear without a dependency
bump) with the bundled litellm.model_cost as offline fallback. Costs are
normalized to USD per 1M tokens.
"""
import asyncio
import logging
import time
from typing import Optional

import httpx
from encoding_library.utils.retry import is_transient_http_error, retry
from fastapi import APIRouter, Request
from pydantic import BaseModel

from graph import messages
from graph.credentials import resolve_api_key
import service_auth
from routes.body_keys import refuse_body_key

logger = logging.getLogger(__name__)

router = APIRouter()

_VENDOR_TIMEOUT_S = 30.0

# LiteLLM's continuously-updated price/limits map (same schema as
# litellm.model_cost, which is a bundled snapshot of this file)
_LITELLM_PRICE_MAP_URL = (
    "https://raw.githubusercontent.com/BerriAI/litellm/main/"
    "model_prices_and_context_window.json"
)
_PRICE_MAP_TTL_S = 6 * 60 * 60
_price_map_cache: dict = {}
_price_map_fetched_at: float = 0.0


class VendorKey(BaseModel):
    provider: str  # "openai" | "anthropic" | "gemini"
    # The key is resolved here: the platform key by id, else the customer's
    # own key. A body that carries `api_key` is refused (UA-509).
    platform_key_id: Optional[str] = None
    customer_id: Optional[str] = None
    api_key: str = ""


class ModelMetadataRequest(BaseModel):
    vendors: list[VendorKey]


class ModelMetadata(BaseModel):
    model: str
    max_output_tokens: Optional[int] = None
    max_input_tokens: Optional[int] = None
    # USD per 1M tokens, from the LiteLLM price map (vendor APIs carry no pricing)
    input_cost_per_mtok: Optional[float] = None
    output_cost_per_mtok: Optional[float] = None
    cache_read_cost_per_mtok: Optional[float] = None
    cache_write_cost_per_mtok: Optional[float] = None
    # Audio-token rates (realtime voice models bill audio separately from text)
    input_audio_cost_per_mtok: Optional[float] = None
    output_audio_cost_per_mtok: Optional[float] = None
    cache_read_audio_cost_per_mtok: Optional[float] = None


class VendorModelMetadata(BaseModel):
    provider: str
    models: list[ModelMetadata]
    error: Optional[str] = None
    # The vendor rejected the key itself (HTTP 401/403), as opposed to an
    # outage or timeout — the caller can flag its stored key invalid
    auth_failed: bool = False


class ModelMetadataResponse(BaseModel):
    vendor_models: list[VendorModelMetadata]


async def _get_price_map(client: httpx.AsyncClient) -> dict:
    """The live LiteLLM price map, cached in-process; bundled catalog on failure."""
    global _price_map_cache, _price_map_fetched_at

    now = time.monotonic()
    if _price_map_cache and now - _price_map_fetched_at < _PRICE_MAP_TTL_S:
        return _price_map_cache
    try:
        resp = await client.get(_LITELLM_PRICE_MAP_URL)
        resp.raise_for_status()
        fetched = resp.json()
        if isinstance(fetched, dict) and fetched:
            _price_map_cache = fetched
            _price_map_fetched_at = now
            logger.info("Fetched live LiteLLM price map (%d models)", len(fetched))
            return _price_map_cache
        logger.warning("Live LiteLLM price map response was empty/malformed")
    except Exception as e:
        logger.warning("Failed to fetch live LiteLLM price map: %s", e)

    if _price_map_cache:  # stale live copy beats the bundled snapshot
        return _price_map_cache
    import litellm

    return litellm.model_cost


def _model_info(price_map: dict, provider: str, model: str) -> dict:
    return price_map.get(model) or price_map.get(f"{provider}/{model}") or {}


def _catalog_limits(price_map: dict, provider: str, model: str) -> tuple[Optional[int], Optional[int]]:
    """(max_output_tokens, max_input_tokens) from the price map, or Nones."""
    info = _model_info(price_map, provider, model)
    max_out = info.get("max_output_tokens") or info.get("max_tokens")
    max_in = info.get("max_input_tokens")
    return (
        int(max_out) if max_out else None,
        int(max_in) if max_in else None,
    )


def _per_mtok(info: dict, key: str) -> Optional[float]:
    per_token = info.get(key)
    if per_token is None:
        return None
    try:
        return round(float(per_token) * 1_000_000, 6)
    except (TypeError, ValueError):
        return None


def _catalog_pricing(price_map: dict, provider: str, model: str) -> dict:
    """Pricing kwargs for ModelMetadata, normalized to USD per 1M tokens."""
    info = _model_info(price_map, provider, model)
    return {
        "input_cost_per_mtok": _per_mtok(info, "input_cost_per_token"),
        "output_cost_per_mtok": _per_mtok(info, "output_cost_per_token"),
        "cache_read_cost_per_mtok": _per_mtok(info, "cache_read_input_token_cost"),
        "cache_write_cost_per_mtok": _per_mtok(info, "cache_creation_input_token_cost"),
        "input_audio_cost_per_mtok": _per_mtok(info, "input_cost_per_audio_token"),
        "output_audio_cost_per_mtok": _per_mtok(info, "output_cost_per_audio_token"),
        "cache_read_audio_cost_per_mtok": _per_mtok(info, "cache_read_input_audio_token_cost"),
    }


@retry("vendor_metadata", retry_if=is_transient_http_error)
async def _fetch_anthropic(
    client: httpx.AsyncClient, api_key: str, price_map: dict
) -> list[ModelMetadata]:
    models: list[ModelMetadata] = []
    after_id: Optional[str] = None
    headers = {"x-api-key": api_key, "anthropic-version": "2023-06-01"}
    while True:
        params: dict = {"limit": 100}
        if after_id:
            params["after_id"] = after_id
        resp = await client.get(
            "https://api.anthropic.com/v1/models", headers=headers, params=params
        )
        resp.raise_for_status()
        body = resp.json()
        for item in body.get("data", []):
            model_id = item.get("id")
            if not model_id:
                continue
            # Newer API versions return the caps directly; older ones don't
            max_out = item.get("max_tokens")
            max_in = item.get("max_input_tokens")
            if not max_out or not max_in:
                ll_out, ll_in = _catalog_limits(price_map, "anthropic", model_id)
                max_out = max_out or ll_out
                max_in = max_in or ll_in
            models.append(
                ModelMetadata(
                    model=model_id,
                    max_output_tokens=max_out,
                    max_input_tokens=max_in,
                    **_catalog_pricing(price_map, "anthropic", model_id),
                )
            )
        if not body.get("has_more"):
            break
        after_id = body.get("last_id")
        if not after_id:
            break
    return models


@retry("vendor_metadata", retry_if=is_transient_http_error)
async def _fetch_gemini(
    client: httpx.AsyncClient, api_key: str, price_map: dict
) -> list[ModelMetadata]:
    models: list[ModelMetadata] = []
    page_token: Optional[str] = None
    # Header, not ?key= — URLs end up in httpx's request log and in errors
    headers = {"x-goog-api-key": api_key}
    while True:
        params: dict = {"pageSize": 200}
        if page_token:
            params["pageToken"] = page_token
        resp = await client.get(
            "https://generativelanguage.googleapis.com/v1beta/models",
            headers=headers, params=params,
        )
        resp.raise_for_status()
        body = resp.json()
        for item in body.get("models", []):
            if "generateContent" not in (item.get("supportedGenerationMethods") or []):
                continue
            model_id = (item.get("name") or "").removeprefix("models/")
            if not model_id:
                continue
            max_out = item.get("outputTokenLimit")
            max_in = item.get("inputTokenLimit")
            if not max_out or not max_in:
                ll_out, ll_in = _catalog_limits(price_map, "gemini", model_id)
                max_out = max_out or ll_out
                max_in = max_in or ll_in
            models.append(
                ModelMetadata(
                    model=model_id,
                    max_output_tokens=max_out,
                    max_input_tokens=max_in,
                    **_catalog_pricing(price_map, "gemini", model_id),
                )
            )
        page_token = body.get("nextPageToken")
        if not page_token:
            break
    return models


@retry("vendor_metadata", retry_if=is_transient_http_error)
async def _fetch_openai(
    client: httpx.AsyncClient, api_key: str, price_map: dict
) -> list[ModelMetadata]:
    resp = await client.get(
        "https://api.openai.com/v1/models",
        headers={"Authorization": f"Bearer {api_key}"},
    )
    resp.raise_for_status()
    models: list[ModelMetadata] = []
    for item in resp.json().get("data", []):
        model_id = item.get("id")
        if not model_id:
            continue
        # OpenAI's list API carries no limit or pricing fields — the price map
        # is the only source for both
        max_out, max_in = _catalog_limits(price_map, "openai", model_id)
        models.append(
            ModelMetadata(
                model=model_id,
                max_output_tokens=max_out,
                max_input_tokens=max_in,
                **_catalog_pricing(price_map, "openai", model_id),
            )
        )
    return models


_FETCHERS = {
    "anthropic": _fetch_anthropic,
    "gemini": _fetch_gemini,
    "openai": _fetch_openai,
}


def _describe_failure(e: Exception, api_key: str | None = None) -> tuple[str, bool]:
    """(error message, auth_failed) for a failed vendor fetch.

    str(HTTPStatusError) is unusable here: it drops the vendor's reason
    ("invalid x-api-key", "Incorrect API key provided", missing scopes), the
    one detail that says why a key is rejected, and embeds the full request
    URL — query string included, where a credential must never surface.
    """
    if not isinstance(e, httpx.HTTPStatusError):
        return type(e).__name__, False
    resp = e.response
    reason = None
    try:
        err = resp.json().get("error")
        # OpenAI, Anthropic and Gemini all nest it as {"error": {"message": ...}}
        reason = err.get("message") if isinstance(err, dict) else err
    except (ValueError, AttributeError):
        pass
    url = e.request.url.copy_with(query=None)
    message = f"{resp.status_code} {resp.reason_phrase} from {url}"
    shown = messages.vendor_reason(reason, *([api_key] if api_key else [])) if reason else None
    if shown:
        message += f": {shown}"
    return message, resp.status_code in (401, 403)


async def _fetch_for_vendor(
    client: httpx.AsyncClient, vendor: VendorKey, price_map: dict
) -> VendorModelMetadata:
    fetcher = _FETCHERS.get(vendor.provider)
    if fetcher is None:
        logger.warning("Unsupported provider '%s' in /models/metadata request", vendor.provider)
        return VendorModelMetadata(
            provider=vendor.provider, models=[], error=f"unsupported provider: {vendor.provider}"
        )
    api_key = await asyncio.to_thread(resolve_api_key, vendor.provider, vendor.customer_id, vendor.platform_key_id)
    if not api_key:
        return VendorModelMetadata(provider=vendor.provider, models=[], error="no key for this vendor")
    try:
        models = await fetcher(client, api_key, price_map)
        with_limits = sum(1 for m in models if m.max_output_tokens)
        with_pricing = sum(1 for m in models if m.input_cost_per_mtok is not None)
        logger.info(
            "Model metadata for provider=%s: %d models (%d with output limits, %d with pricing)",
            vendor.provider, len(models), with_limits, with_pricing,
        )
        return VendorModelMetadata(provider=vendor.provider, models=models)
    except Exception as e:
        error, auth_failed = _describe_failure(e, api_key)
        # The vendor's reason can quote the key, so the log keeps only the
        # status (or error type); the proxy redacts the full text.
        status = e.response.status_code if isinstance(e, httpx.HTTPStatusError) else type(e).__name__
        logger.warning("Failed to fetch model metadata for provider=%s (%s)", vendor.provider, status)
        return VendorModelMetadata(
            provider=vendor.provider, models=[], error=error, auth_failed=auth_failed
        )


@router.post("/models/metadata")
async def model_metadata(req: ModelMetadataRequest, request: Request) -> ModelMetadataResponse:
    for vendor in req.vendors:
        refuse_body_key(vendor.api_key, source="model_metadata", vendor=vendor.provider)
        vendor.customer_id = service_auth.claimed_customer(request, vendor.customer_id)
        if vendor.platform_key_id:
            service_auth.require_admin(request)
    async with httpx.AsyncClient(timeout=_VENDOR_TIMEOUT_S) as client:
        price_map = await _get_price_map(client)
        results = await asyncio.gather(
            *(_fetch_for_vendor(client, v, price_map) for v in req.vendors)
        )
    return ModelMetadataResponse(vendor_models=list(results))
