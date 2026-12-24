"""A turn's cost (the proxy's CostCalculationService.turnCost): the vendor's
token buckets priced at catalog rates in USD per million tokens. Each model's
share of the turn (a helper, a For each vendor, a step on its own model) at
its own rates, the rest at the turn's; null, never a guess, when any share is
unpriced. Rounded to 10 decimals as the proxy rounds (half up).

Rates are a callable (vendor, model) -> dict | None with the keys input,
output, cache_read, cache_write, input_audio, output_audio, cache_read_audio:
`bundled_rates` reads the LiteLLM map pinned with the engine (price_map.py),
`overlaid` puts an admin's catalog rates over it.
"""
import math
from typing import Callable, Optional

Rates = Optional[dict]
RateLookup = Callable[[str, str], Rates]


def _round(value: float) -> float:
    return math.floor(value * 1e10 + 0.5) / 1e10


def _per_mtok(tokens: int, rate: float) -> float:
    return tokens * rate / 1_000_000.0


def _key(vendor: str) -> str:
    from turn_semantics.ids import vendor_name
    return vendor_name(vendor)


def cost(rates: RateLookup, vendor: str, model: str, usage: dict) -> Optional[float]:
    """One model's tokens priced; None when it has no pricing or no tokens."""
    input_tokens, output_tokens = usage.get("input_tokens") or 0, usage.get("output_tokens") or 0
    if input_tokens == 0 and output_tokens == 0:
        return None
    entry = rates(vendor, model) or {}
    if entry.get("input") is None and entry.get("output") is None:
        return None
    in_rate, out_rate = entry.get("input") or 0.0, entry.get("output") or 0.0
    cache_read_rate = entry.get("cache_read") if entry.get("cache_read") is not None else in_rate
    cache_write_rate = entry.get("cache_write") if entry.get("cache_write") is not None else in_rate
    in_audio_rate = entry.get("input_audio") if entry.get("input_audio") is not None else in_rate
    out_audio_rate = entry.get("output_audio") if entry.get("output_audio") is not None else out_rate
    cache_read = usage.get("cache_read_tokens") or 0
    cache_write = usage.get("cache_write_tokens") or 0
    uncached = max(0, input_tokens - cache_read - cache_write)
    audio_in = min(max(usage.get("audio_input_tokens") or 0, 0), uncached)
    audio_out = min(max(usage.get("audio_output_tokens") or 0, 0), max(output_tokens, 0))
    total = (_per_mtok(uncached - audio_in, in_rate) + _per_mtok(audio_in, in_audio_rate)
             + _per_mtok(cache_read, cache_read_rate) + _per_mtok(cache_write, cache_write_rate)
             + _per_mtok(output_tokens - audio_out, out_rate) + _per_mtok(audio_out, out_audio_rate))
    return _round(total)


def reasoning_cost(rates: RateLookup, vendor: str, model: str, reasoning_tokens: int) -> Optional[float]:
    if not reasoning_tokens:
        return None
    out_rate = (rates(vendor, model) or {}).get("output")
    return None if out_rate is None else _round(_per_mtok(reasoning_tokens, out_rate))


def turn_cost(rates: RateLookup, vendor: str, model: str, usage: dict,
              reasoning_tokens: Optional[int], by_model: list[dict]) -> dict:
    """{cost_usd, reasoning_cost_usd, shares}; shares is empty when the turn ran on its own model alone."""
    own_key = (_key(vendor), model)
    grouped: dict[tuple, list[dict]] = {}
    for part in by_model:
        grouped.setdefault((_key(part["vendor"]), part["model"]), []).append(part)
    others = []
    for (part_vendor, part_model), parts in grouped.items():
        if (part_vendor, part_model) == own_key:
            continue
        others.append(((parts[0]["vendor"], part_model), {
            "input_tokens": sum(p.get("input_tokens") or 0 for p in parts),
            "output_tokens": sum(p.get("output_tokens") or 0 for p in parts),
            "cache_read_tokens": sum(p.get("cache_read_tokens") or 0 for p in parts),
            "cache_write_tokens": sum(p.get("cache_write_tokens") or 0 for p in parts),
        }, sum(p.get("reasoning_tokens") or 0 for p in parts)))

    def rest(bucket: str) -> int:
        return max(0, (usage.get(bucket) or 0) - sum(o[1][bucket] for o in others))

    own = dict(usage) if not others else {
        "input_tokens": rest("input_tokens"), "output_tokens": rest("output_tokens"),
        "cache_read_tokens": rest("cache_read_tokens"), "cache_write_tokens": rest("cache_write_tokens"),
        "audio_input_tokens": usage.get("audio_input_tokens"), "audio_output_tokens": usage.get("audio_output_tokens"),
    }
    own_reasoning = max(0, (reasoning_tokens or 0) - sum(o[2] for o in others))
    shares = []
    for (share_vendor, share_model), tokens, reasoning in [((vendor, model), own, own_reasoning)] + others:
        billed = (tokens.get("input_tokens") or 0) + (tokens.get("output_tokens") or 0) > 0
        if not billed and reasoning == 0:
            continue
        shares.append({
            "vendor": share_vendor, "model": share_model,
            "input_tokens": tokens.get("input_tokens") or 0, "output_tokens": tokens.get("output_tokens") or 0,
            "cache_read_tokens": tokens.get("cache_read_tokens") or 0,
            "cache_write_tokens": tokens.get("cache_write_tokens") or 0,
            "reasoning_tokens": reasoning,
            "cost_usd": cost(rates, share_vendor, share_model, tokens) if billed else None,
            "reasoning_cost_usd": reasoning_cost(rates, share_vendor, share_model, reasoning),
        })

    def total(of: list[dict], field: str) -> Optional[float]:
        if not of or any(s[field] is None for s in of):
            return None
        return _round(sum(s[field] for s in of))

    return {
        "cost_usd": total([s for s in shares if s["input_tokens"] + s["output_tokens"] > 0], "cost_usd"),
        "reasoning_cost_usd": total([s for s in shares if s["reasoning_tokens"] > 0], "reasoning_cost_usd"),
        "shares": shares if others else [],
    }


_LITELLM_FIELDS = {
    "input": "input_cost_per_token", "output": "output_cost_per_token",
    "cache_read": "cache_read_input_token_cost", "cache_write": "cache_creation_input_token_cost",
    "input_audio": "input_cost_per_audio_token", "output_audio": "output_cost_per_audio_token",
}
_LITELLM_PROVIDERS = {"CLAUDE": "anthropic", "OPENAI": "openai", "GEMINI": "gemini"}


def bundled_rates(vendor: str, model: str) -> Rates:
    """Rates from the LiteLLM map bundled with the engine, per million tokens; None when it has no price."""
    import litellm

    provider = _LITELLM_PROVIDERS.get(_key(vendor), _key(vendor))
    entry = litellm.model_cost.get(model) or litellm.model_cost.get(f"{provider}/{model}")
    if not isinstance(entry, dict):
        return None
    out = {name: float(entry[field]) * 1_000_000 for name, field in _LITELLM_FIELDS.items()
           if isinstance(entry.get(field), (int, float))}
    return out if ("input" in out or "output" in out) else None


def overlaid(catalog: RateLookup, fallback: RateLookup = bundled_rates) -> RateLookup:
    """The admin's catalog rates where it has them, else the bundled map."""
    def lookup(vendor: str, model: str) -> Rates:
        entry = catalog(vendor, model)
        if entry and (entry.get("input") is not None or entry.get("output") is not None):
            return entry
        return fallback(vendor, model)
    return lookup
