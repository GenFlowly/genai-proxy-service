import os
import re
import threading
import time
import logging
from typing import Optional, Tuple

import boto3

from encoding_library.observability import count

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

# The date suffix of a dated snapshot id ("claude-opus-4-5-20251101"): ASCII
# digits only, as the proxy's Regex("\\d{8}") matches them.
_DATED_SUFFIX = re.compile(r"[0-9]{8}")


def _catalog_item(vendor: str, model: str) -> Optional[dict]:
    """
    The AIModelCatalog row that prices `model`, found in the proxy's order
    (ModelCatalogService.getCatalogEntry, ModelCatalogRepository): the row
    of the id itself, one GetItem on the table key (aiVendor, model); else,
    for an alias the LiteLLM-sourced catalog only lists dated snapshots of,
    the newest of those: one Query on aiVendor with begins_with(model,
    "<model>-"), newest first, one page, the first whose rest is an 8-digit
    date ("claude-opus-4-5" -> "claude-opus-4-5-20251101"). A dated id the
    catalog lacks is never priced as its base model. Projected to the model
    id and the four rates; None when no row fits. Shared test cases with
    the proxy: tests/fixtures/model_catalog_lookup_cases.json.
    """
    names = {"#m": "model", **{f"#r{i}": name for i, name in enumerate(_RATE_ATTRIBUTES)}}
    projection = ", ".join(names)
    item = ai_model_catalog_table.get_item(
        Key={'aiVendor': vendor, 'model': model},
        ProjectionExpression=projection,
        ExpressionAttributeNames=names,
    ).get('Item')
    if item:
        return item
    prefix = f"{model}-"
    response = ai_model_catalog_table.query(
        KeyConditionExpression="#v = :v AND begins_with(#m, :p)",
        ProjectionExpression=projection,
        ExpressionAttributeNames={"#v": "aiVendor", **names},
        ExpressionAttributeValues={":v": vendor, ":p": prefix},
        ScanIndexForward=False,
    )
    for candidate in response.get('Items') or []:
        if _DATED_SUFFIX.fullmatch(str(candidate.get('model', '')).removeprefix(prefix)):
            return candidate
    return None


def _llm_rates_of(vendor: str, model: str) -> Optional[dict]:
    """The AIModelCatalog rates of an LLM, from the row _catalog_item finds,
    cached in-process for [_CACHE_TTL_SECONDS] (a miss too); None when no
    row has an input or output rate. vendor is the proxy's AIVendor name:
    OPENAI, CLAUDE, GEMINI, else the lowercase provider id."""
    key = (vendor, model)
    cached = _llm_rates.get(key)
    now = time.time()
    if cached is not None and now - cached[1] < _CACHE_TTL_SECONDS:
        return cached[0]
    try:
        item = _catalog_item(vendor, model) or {}
    except Exception:
        logger.warning("Failed to look up LLM price for %s/%s", vendor, model, exc_info=True)
        return cached[0] if cached is not None else None
    rates = {name: float(item[name]) for name in _RATE_ATTRIBUTES if item.get(name) is not None}
    found = rates if ("inputCostPerMTok" in rates or "outputCostPerMTok" in rates) else None
    _llm_rates[key] = (found, now)
    return found


# (vendor, model) pairs already logged as unpriced in this process; cleared
# when full, so a long run logs a pair again now and then rather than never.
_UNPRICED_LOGGED_MAX = 1024
_unpriced_logged: set = set()
_unpriced_lock = threading.Lock()


def _report_unpriced(vendor: str, model: str) -> None:
    """A call the catalog can't price: llm_cost_unpriced_total{vendor,model}
    (the proxy's alarmed metric) every time, a log line once per pair."""
    count("llm_cost_unpriced_total", vendor=vendor, model=model)
    with _unpriced_lock:
        if (vendor, model) in _unpriced_logged:
            return
        if len(_unpriced_logged) >= _UNPRICED_LOGGED_MAX:
            _unpriced_logged.clear()
        _unpriced_logged.add((vendor, model))
    logger.warning("No catalog pricing for %s/%s: its calls are recorded without costUsd", vendor, model)


def get_llm_cost_usd(
    vendor: str, model: str, input_tokens: int, output_tokens: int,
    cache_read_tokens: int = 0, cache_write_tokens: int = 0,
) -> Optional[float]:
    """An LLM call's cost from the catalog, with the proxy's arithmetic
    (CostCalculationService): input tokens not read from or written to the
    cache at the input rate, cache reads and writes at their rates (the input
    rate when the catalog has none), output at the output rate; rounded to
    10 decimals. The model's rates are found as the proxy finds them
    (_catalog_item). None (never a guess) when the model used no tokens or
    has no price; the latter is counted and logged (_report_unpriced)."""
    if not input_tokens and not output_tokens:
        return None
    rates = _llm_rates_of(vendor, model)
    if rates is None:
        _report_unpriced(vendor, model)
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
