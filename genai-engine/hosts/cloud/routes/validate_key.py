"""Vendor API key validation.

Model listing (/models) is served from LiteLLM's static catalog and never
touches the vendor, so it can't tell whether a key works. This endpoint makes
one cheap authenticated call to the vendor (their list-models API) purely to
check the key.
"""
import asyncio
import logging

from fastapi import APIRouter, Request
from pydantic import BaseModel

from encoding_library.observability import redact
from graph.credentials import platform_key_plaintext, stored_customer_key
from graph_tools.providers import safe_client
import service_auth
from routes.body_keys import refuse_body_key

logger = logging.getLogger(__name__)

router = APIRouter()

_PROBE_TIMEOUT_SECONDS = 15.0


class ValidateKeyRequest(BaseModel):
    provider: str  # "openai" | "anthropic" | "gemini" | "voyage"
    # The key is read here by id (UA-507): the customer's item under
    # `stored_vendor` (the staging item `stored_vendor#PENDING` while the proxy
    # validates a key before promoting it), or the platform row
    # `platform_key_id` whatever its status. A body that carries `api_key` is
    # refused (UA-509).
    customer_id: str | None = None
    stored_vendor: str | None = None
    staged: bool = False
    platform_key_id: str | None = None
    api_key: str = ""


class ValidateKeyResponse(BaseModel):
    provider: str
    valid: bool
    error: str | None = None


async def _check_openai(api_key: str) -> None:
    from openai import AsyncOpenAI
    await AsyncOpenAI(api_key=api_key).models.list()


async def _check_anthropic(api_key: str) -> None:
    from anthropic import AsyncAnthropic
    await AsyncAnthropic(api_key=api_key).models.list(limit=1)


async def _check_gemini(api_key: str) -> None:
    from google import genai

    # The client MUST outlive the await: google-genai auto-closes its aiohttp
    # session when the Client is garbage-collected, and the one-liner
    # `genai.Client(...).aio.models.list()` drops the only reference mid-call
    # — the in-flight request then dies with a bare AssertionError.
    client = genai.Client(api_key=api_key)
    try:
        await client.aio.models.list()
    finally:
        await client.aio.aclose()


async def _check_voyage(api_key: str) -> None:
    # Voyage has no list-models endpoint; a one-token embed is the cheapest
    # authenticated call there is.
    import httpx

    async with httpx.AsyncClient(timeout=15) as client:
        response = await client.post(
            "https://api.voyageai.com/v1/embeddings",
            headers={"Authorization": f"Bearer {api_key}"},
            json={"input": ["ping"], "model": "voyage-4"},
        )
        response.raise_for_status()


# Popular providers whose api_base LiteLLM cannot resolve generically but
# that expose a standard bearer-authenticated GET /models.
_API_BASE_OVERRIDES = {
    "openrouter": "https://openrouter.ai/api/v1",
    "cohere": "https://api.cohere.com/v1",
    "cohere_chat": "https://api.cohere.com/v1",
}


def _openai_compat_base(provider: str) -> str | None:
    if provider in _API_BASE_OVERRIDES:
        return _API_BASE_OVERRIDES[provider]
    try:
        from litellm import get_llm_provider
        return get_llm_provider(model=f"{provider}/probe")[3]
    except Exception:
        return None


async def _check_via_litellm(provider: str, api_key: str) -> None:
    """Generic checker for any LiteLLM-cataloged provider.

    Preferred probe: the provider's list-models API (GET {base}/models with
    the bearer key) — auth-only, free, and independent of account balance, so
    a valid key on an out-of-credit account still validates. Providers with
    no resolvable OpenAI-compatible base (or whose /models endpoint is
    nonstandard) fall back to a one-token completion on their cheapest chat
    model; anything that authenticates counts as a valid key.
    """
    import litellm

    chat_models = [
        m for m in litellm.models_by_provider.get(provider, [])
        if (litellm.model_cost.get(m) or {}).get("mode") in ("chat", None)
    ]
    if not chat_models:
        raise ValueError(f"Unsupported provider: {provider}")

    base = _openai_compat_base(provider)
    if base:
        # The base comes from the provider the request names, so it goes through
        # safe_client: https, public addresses only, no redirects (the key rides
        # in the header). A refused base is not probed another way either.
        url = f"{base.rstrip('/')}/models"
        response = await safe_client.request(
            "GET", url, customer_id=None, headers={"Authorization": f"Bearer {api_key}"}, timeout=_PROBE_TIMEOUT_SECONDS,
        )
        if response.status_code in (401, 403):
            raise PermissionError(f"{response.status_code} from {provider}'s list-models API")
        if response.ok:
            # Success only proves the key if the endpoint actually checks
            # auth — some providers serve /models publicly (OpenRouter).
            anonymous = await safe_client.request("GET", url, customer_id=None, timeout=_PROBE_TIMEOUT_SECONDS)
            if not anonymous.ok:
                return
            logger.info(
                "list-models endpoint for provider=%s is public; trying completion",
                provider,
            )
        else:
            # Any other status = endpoint quirk (404, 405, 3xx, ...) — the probe
            # is inconclusive about the KEY, fall through to the completion.
            logger.info(
                "list-models probe inconclusive for provider=%s (%s); trying completion",
                provider, response.status_code,
            )

    # Cheapest reasonable probe: prefer the model with the lowest input cost
    model = min(
        chat_models,
        key=lambda m: (litellm.model_cost.get(m) or {}).get("input_cost_per_token") or float("inf"),
    )
    if not model.startswith(f"{provider}/"):
        model = f"{provider}/{model}"
    await litellm.acompletion(
        model=model,
        api_key=api_key,
        messages=[{"role": "user", "content": "ping"}],
        max_tokens=1,
    )


_CHECKERS = {
    "openai": _check_openai,
    "anthropic": _check_anthropic,
    "gemini": _check_gemini,
    "voyage": _check_voyage,
}


def _key_to_check(req: ValidateKeyRequest) -> str | None:
    """The key the request names: the platform row by id, else the customer's
    stored or staged item."""
    if req.platform_key_id:
        key = platform_key_plaintext(req.platform_key_id, req.provider)
        if key:
            return key
    if req.customer_id and req.stored_vendor:
        key = stored_customer_key(req.customer_id, req.stored_vendor, staged=req.staged)
        if key:
            return key
    return None


@router.post("/validate-key")
async def validate_key(req: ValidateKeyRequest, request: Request) -> ValidateKeyResponse:
    req.customer_id = service_auth.claimed_customer(request, req.customer_id)
    if req.platform_key_id:
        service_auth.require_admin(request)
    refuse_body_key(req.api_key, source="validate_key", vendor=req.provider)
    checker = _CHECKERS.get(req.provider)
    if checker is None:
        async def checker(api_key: str) -> None:
            await _check_via_litellm(req.provider, api_key)
    api_key = await asyncio.to_thread(_key_to_check, req)
    if not api_key:
        return ValidateKeyResponse(provider=req.provider, valid=False, error="no key to check")
    try:
        await checker(api_key)
        return ValidateKeyResponse(provider=req.provider, valid=True)
    except Exception as e:
        # The vendor's message can quote the key: it is redacted here, with the
        # key in hand, and the log keeps only the error type.
        logger.info("Key validation failed for provider=%s (%s)", req.provider, type(e).__name__)
        return ValidateKeyResponse(provider=req.provider, valid=False, error=redact(str(e), api_key, strict=True))
