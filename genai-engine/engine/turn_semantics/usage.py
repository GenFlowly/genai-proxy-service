"""The Cost and Usage rollup of a reply (the proxy's
UsageRollupRepository.incrementLlmUsage): one CustomerAIUsage row per day,
vendor and model, `<YYYY-MM-DD>#llm#<vendor>#<model>`, that each reply adds
its request, tokens and cost to. A reply that ran partly on other models adds
each model's share to that model's row and the rest to its own.

`llm_rollup` gives the additions; a host applies them atomically (DynamoDB
ADD in the cloud).
"""
import re
from typing import Optional

LLM_CATEGORY = "llm"
EXTRA_PREFIX = "extra."
MAX_EXTRAS = 32
_EXTRA_NAME = re.compile(r"^[A-Za-z][A-Za-z0-9_]{0,63}$")


def usage_key(date: str, vendor: str, model: str) -> str:
    return f"{date}#{LLM_CATEGORY}#{vendor}#{model}"


def _rest(total: Optional[int], others: list[dict], field: str) -> Optional[int]:
    return None if total is None else max(0, total - sum(o.get(field) or 0 for o in others))


def llm_rollup(reply: dict, shares: list[dict], date: str) -> list[dict]:
    """[{"key", "vendor", "model", "add": {attribute: number}}] for one reply row
    (rows.message_item) and its cost shares (cost.turn_cost's), dated `date`."""
    from turn_semantics.ids import vendor_name

    config = (reply.get("aiConfig") or [None])[0]
    if not config or (not reply.get("inputTokens") and not reply.get("outputTokens")):
        return []
    vendor, model = config["aiVendor"], config["model"]

    def own(share):
        return vendor_name(share["vendor"]) == vendor and share["model"] == model

    others = [s for s in shares if not own(s)]
    mine = next((s for s in shares if own(s)), None)
    own_numbers = {
        "costUsd": reply.get("costUsd") if not shares else (mine or {}).get("cost_usd"),
        "reasoningCostUsd": reply.get("reasoningCostUsd") if not shares else (mine or {}).get("reasoning_cost_usd"),
        "inputTokens": _rest(reply.get("inputTokens"), others, "input_tokens"),
        "outputTokens": _rest(reply.get("outputTokens"), others, "output_tokens"),
        "totalTokens": None if reply.get("totalTokens") is None else max(
            0, reply["totalTokens"] - sum((o.get("input_tokens") or 0) + (o.get("output_tokens") or 0) for o in others)),
        "cacheReadTokens": _rest(reply.get("tokensReadFromCache"), others, "cache_read_tokens"),
        "cacheWriteTokens": _rest(reply.get("tokensWrittenToCache"), others, "cache_write_tokens"),
        "reasoningTokens": _rest(reply.get("reasoningTokens"), others, "reasoning_tokens"),
    }
    own_add = {"requestCount": 1, **{k: v for k, v in own_numbers.items() if v is not None}}
    for attribute in ("audioInputTokens", "audioOutputTokens"):
        if (reply.get(attribute) or 0) > 0:
            own_add[attribute] = reply[attribute]
    extras = [(k, v) for k, v in (reply.get("extraTokens") or {}).items() if _EXTRA_NAME.match(k) and v > 0]
    for name, count in extras[:MAX_EXTRAS]:
        own_add[f"{EXTRA_PREFIX}{name}"] = count
    out = []
    for share in others:
        share_vendor = vendor_name(share["vendor"])
        add = {"costUsd": share.get("cost_usd"), "reasoningCostUsd": share.get("reasoning_cost_usd"),
               "inputTokens": share.get("input_tokens") or 0, "outputTokens": share.get("output_tokens") or 0,
               "totalTokens": (share.get("input_tokens") or 0) + (share.get("output_tokens") or 0),
               "cacheReadTokens": share.get("cache_read_tokens") or 0, "cacheWriteTokens": share.get("cache_write_tokens") or 0,
               "reasoningTokens": share.get("reasoning_tokens") or 0}
        out.append({"key": usage_key(date, share_vendor, share["model"]), "vendor": share_vendor, "model": share["model"],
                    "add": {k: v for k, v in add.items() if v is not None}})
    out.append({"key": usage_key(date, vendor, model), "vendor": vendor, "model": model, "add": own_add})
    return out
