import os
import time
import logging
from typing import Optional, Tuple

import boto3

logger = logging.getLogger(__name__)

region_name = os.environ.get('AWS_REGION', 'us-east-1')
dynamodb = boto3.resource('dynamodb', region_name=region_name)

AI_MODEL_CATALOG_TABLE_NAME = os.environ.get('AI_MODEL_CATALOG_TABLE', 'AIModelCatalog')
ai_model_catalog_table = dynamodb.Table(AI_MODEL_CATALOG_TABLE_NAME)

_CACHE_TTL_SECONDS = 60 * 60
_cache: dict[Tuple[str, str], Tuple[Optional[float], float]] = {}


def get_embedding_cost_per_mtok(vendor: str, model: str) -> Optional[float]:
    """
    USD per 1M tokens for an embedding model, read from the AIModelCatalog
    table (PK=aiVendor, SK=model — the same table/pattern genai-proxy-server's
    ModelCatalogService uses for LLM pricing, synced from the LiteLLM price
    map). vendor must be the EmbeddingVendor name ("VOYAGE"/"OPENAI"), not a
    lowercase provider string — that's the key genai-proxy-server writes rows
    under. Returns None (never a guess) when the catalog has no price for the
    model, e.g. before the first daily sync. Cached in-process for
    [_CACHE_TTL_SECONDS] to avoid a DynamoDB round trip per embed call.
    """
    key = (vendor, model)
    cached = _cache.get(key)
    now = time.time()
    if cached is not None and now - cached[1] < _CACHE_TTL_SECONDS:
        return cached[0]

    try:
        response = ai_model_catalog_table.get_item(Key={'aiVendor': vendor, 'model': model})
        item = response.get('Item')
        rate = float(item['inputCostPerMTok']) if item and item.get('inputCostPerMTok') is not None else None
    except Exception:
        logger.warning("Failed to look up embedding price for %s/%s", vendor, model, exc_info=True)
        # Don't poison the cache with a transient DynamoDB failure — serve the
        # previous value (even if stale/None) rather than caching a false None.
        return cached[0] if cached is not None else None

    _cache[key] = (rate, now)
    return rate


_RATE_ATTRIBUTES = ("inputCostPerMTok", "outputCostPerMTok", "cacheReadCostPerMTok", "cacheWriteCostPerMTok")
_llm_rates: dict[Tuple[str, str], Tuple[Optional[dict], float]] = {}


def _llm_rates_of(vendor: str, model: str) -> Optional[dict]:
    """The AIModelCatalog rates of an LLM (one GetItem on the table key
    (aiVendor, model), projected to the four rates), cached in-process for
    [_CACHE_TTL_SECONDS]; None when the catalog has no input or output rate.
    vendor is the proxy's AIVendor name: OPENAI, CLAUDE, GEMINI, else the
    lowercase provider id."""
    key = (vendor, model)
    cached = _llm_rates.get(key)
    now = time.time()
    if cached is not None and now - cached[1] < _CACHE_TTL_SECONDS:
        return cached[0]
    try:
        item = ai_model_catalog_table.get_item(
            Key={'aiVendor': vendor, 'model': model},
            ProjectionExpression=", ".join(f"#r{i}" for i in range(len(_RATE_ATTRIBUTES))),
            ExpressionAttributeNames={f"#r{i}": name for i, name in enumerate(_RATE_ATTRIBUTES)},
        ).get('Item') or {}
    except Exception:
        logger.warning("Failed to look up LLM price for %s/%s", vendor, model, exc_info=True)
        return cached[0] if cached is not None else None
    rates = {name: float(item[name]) for name in _RATE_ATTRIBUTES if item.get(name) is not None}
    found = rates if ("inputCostPerMTok" in rates or "outputCostPerMTok" in rates) else None
    _llm_rates[key] = (found, now)
    return found


def get_llm_cost_usd(
    vendor: str, model: str, input_tokens: int, output_tokens: int,
    cache_read_tokens: int = 0, cache_write_tokens: int = 0,
) -> Optional[float]:
    """An LLM call's cost from the catalog, with the proxy's arithmetic
    (CostCalculationService): input tokens not read from or written to the
    cache at the input rate, cache reads and writes at their rates (the input
    rate when the catalog has none), output at the output rate; rounded to
    10 decimals. None (never a guess) when the model has no price or used no
    tokens."""
    if not input_tokens and not output_tokens:
        return None
    rates = _llm_rates_of(vendor, model)
    if rates is None:
        return None
    in_rate = rates.get("inputCostPerMTok", 0.0)
    out_rate = rates.get("outputCostPerMTok", 0.0)
    uncached = max(int(input_tokens or 0) - int(cache_read_tokens or 0) - int(cache_write_tokens or 0), 0)
    cost = (
        uncached * in_rate
        + int(cache_read_tokens or 0) * rates.get("cacheReadCostPerMTok", in_rate)
        + int(cache_write_tokens or 0) * rates.get("cacheWriteCostPerMTok", in_rate)
        + int(output_tokens or 0) * out_rate
    ) / 1_000_000
    return round(cost, 10)
