"""Token usage of an LLM call, in the platform's buckets.

Every vendor reports usage under its own names. They map onto fixed buckets:

    input_tokens, output_tokens, total_tokens   every token in and out
    cache_read_tokens                            prompt tokens read from the cache (part of input)
    cache_creation_tokens                        prompt tokens written to the cache (part of input)
    reasoning_tokens                             thinking tokens (part of output)
    audio_input_tokens, audio_output_tokens      audio tokens (part of input and output)

Every other count a vendor reports goes into `extra`, keyed by the vendor's
own field name (`accepted_prediction_tokens`, `cache_1h`, ...), so a bucket a
vendor adds later is recorded without a code change. The proxy adds the
fixed buckets and each `extra` name to the customer's usage rollup.

Counts that only restate another bucket (the text share of the prompt, a
cache miss count) are left out, and so are non-integer values (latencies,
costs, tier names).
"""
import re

BUCKETS = (
    "input_tokens", "output_tokens", "total_tokens",
    "cache_read_tokens", "cache_creation_tokens", "reasoning_tokens",
    "audio_input_tokens", "audio_output_tokens",
)
EXTRA = "extra"

# An extra name becomes a DynamoDB attribute name and a CSV column in the
# proxy; vendors name their fields in snake or camel case.
_EXTRA_NAME = re.compile(r"^[A-Za-z][A-Za-z0-9_]{0,63}$")
_MAX_EXTRA = 32

# Anthropic's cache writes by lifetime, under LangChain's names for
# cache_creation.ephemeral_5m_input_tokens / ephemeral_1h_input_tokens.
_CACHE_LIFETIMES = {"ephemeral_5m_input_tokens": "cache_5m", "ephemeral_1h_input_tokens": "cache_1h"}

# OpenAI service tiers: LangChain prefixes the detail keys with the tier
# ("flex_cache_read") and adds a per-tier count it derives from the totals.
_SERVICE_TIERS = ("flex", "priority")

# Fields that only restate another bucket's tokens.
_RESTATED = {
    "text_tokens", "prompt_text_tokens", "prompt_cache_miss_tokens",
    "cached_tokens_details", "cache_tokens_details", "tool_use_prompt_tokens_details",
}

# OpenAI-compatible (chat completions, xAI, LiteLLM, DeepSeek, ...) fields
# handled by name in _from_chat_completions.
_CHAT_FIELDS = {
    "prompt_tokens", "completion_tokens", "total_tokens",
    "prompt_tokens_details", "completion_tokens_details",
    "cache_read_input_tokens", "cache_creation_input_tokens",
    "prompt_cache_hit_tokens", "cached_prompt_text_tokens", "reasoning_tokens",
}


def empty_usage() -> dict:
    return {bucket: 0 for bucket in BUCKETS}


def usage_of(message) -> dict:
    """The usage of one LangChain chat-model reply: the fixed buckets from
    `usage_metadata` (streamed and non-streamed replies both carry it), and,
    when the integration kept the vendor's own usage object in
    `response_metadata` (a non-streamed OpenAI-compatible or Anthropic
    reply), the buckets LangChain leaves out of `usage_metadata` as extras."""
    meta = getattr(message, "usage_metadata", None) or {}
    usage = empty_usage()
    usage["input_tokens"] = _count(meta.get("input_tokens"))
    usage["output_tokens"] = _count(meta.get("output_tokens"))
    usage["total_tokens"] = _count(meta.get("total_tokens"))
    extra: dict = {}

    for key, n in (meta.get("input_token_details") or {}).items():
        key = _without_tier(key)
        if key is None:
            continue
        n = _count(n)
        if key == "cache_read":
            usage["cache_read_tokens"] += n
        elif key == "cache_creation":
            usage["cache_creation_tokens"] += n
        elif key == "audio":
            usage["audio_input_tokens"] += n
        elif key in _CACHE_LIFETIMES:
            # LangChain zeroes cache_creation when Anthropic splits it by lifetime.
            usage["cache_creation_tokens"] += n
            _add(extra, _CACHE_LIFETIMES[key], n)
        else:
            _add(extra, key, n)

    for key, n in (meta.get("output_token_details") or {}).items():
        key = _without_tier(key)
        if key is None:
            continue
        n = _count(n)
        if key == "reasoning":
            usage["reasoning_tokens"] += n
        elif key == "audio":
            usage["audio_output_tokens"] += n
        else:
            _add(extra, key, n)

    raw = _raw_usage(message)
    if raw:
        for name, n in from_vendor_usage(raw).get(EXTRA, {}).items():
            extra.setdefault(name, n)
    return _with_extra(usage, extra)


def from_vendor_usage(raw) -> dict:
    """Normalizes a vendor's own usage object: OpenAI chat completions and
    every OpenAI-compatible API (xAI, LiteLLM, DeepSeek, Groq, ...), the
    OpenAI Responses and Realtime APIs, Anthropic Messages, and Gemini (REST
    camelCase or SDK snake_case). The shape tells them apart."""
    raw = _as_dict(raw)
    if not raw:
        return empty_usage()
    keys = {_snake(k) for k in raw}
    if keys & {"prompt_token_count", "candidates_token_count", "response_token_count"}:
        return _from_gemini(raw)
    if keys & {"prompt_tokens", "completion_tokens"}:
        return _from_chat_completions(raw)
    if "input_tokens_details" in raw:
        # Anthropic has output_tokens_details too, never input_tokens_details.
        return _from_openai_details(raw, "input_tokens_details", "output_tokens_details")
    if "input_token_details" in raw or "output_token_details" in raw:
        return _from_openai_details(raw, "input_token_details", "output_token_details")
    return _from_anthropic(raw)


def add_usage(total: dict | None, inc: dict | None) -> dict:
    """Sums two usage dicts, bucket by bucket and `extra` name by name.
    `by_model` is not summed here (see graph.state.merge_by_model)."""
    total, inc = total or {}, inc or {}
    summed = {bucket: total.get(bucket, 0) + inc.get(bucket, 0) for bucket in BUCKETS}
    extra = add_extra(total.get(EXTRA), inc.get(EXTRA))
    if extra:
        summed[EXTRA] = extra
    return summed


def add_extra(current: dict | None, update: dict | None) -> dict:
    """Sums two `extra` maps (vendor bucket name -> count)."""
    merged = dict(current or {})
    for name, n in (update or {}).items():
        merged[name] = merged.get(name, 0) + n
    return merged


def _from_chat_completions(raw: dict) -> dict:
    usage = empty_usage()
    extra: dict = {}
    prompt = _as_dict(raw.get("prompt_tokens_details"))
    completion = _as_dict(raw.get("completion_tokens_details"))
    usage["input_tokens"] = _count(raw.get("prompt_tokens"))
    output = _count(raw.get("completion_tokens"))
    usage["cache_read_tokens"] = _first_count(
        prompt.get("cached_tokens"), raw.get("cache_read_input_tokens"),
        raw.get("prompt_cache_hit_tokens"), raw.get("cached_prompt_text_tokens"))
    usage["cache_creation_tokens"] = _first_count(
        raw.get("cache_creation_input_tokens"), prompt.get("cache_write_tokens"), prompt.get("cache_creation_tokens"))
    usage["audio_input_tokens"] = _count(prompt.get("audio_tokens"))
    usage["audio_output_tokens"] = _count(completion.get("audio_tokens"))
    reasoning = _first_count(completion.get("reasoning_tokens"), raw.get("reasoning_tokens"))
    usage["reasoning_tokens"] = reasoning
    total = _count(raw.get("total_tokens"))
    if reasoning and total == usage["input_tokens"] + output + reasoning:
        # xAI counts reasoning outside completion_tokens; here it is part of output.
        output += reasoning
    usage["output_tokens"] = output
    usage["total_tokens"] = total or usage["input_tokens"] + output

    known_prompt = {"cached_tokens", "audio_tokens", "cache_write_tokens", "cache_creation_tokens"}
    known_completion = {"reasoning_tokens", "audio_tokens"}
    _collect(extra, {k: v for k, v in prompt.items() if k not in known_prompt})
    _collect(extra, {k: v for k, v in completion.items() if k not in known_completion})
    _collect(extra, {k: v for k, v in raw.items() if k not in _CHAT_FIELDS})
    return _with_extra(usage, extra)


def _from_openai_details(raw: dict, input_key: str, output_key: str) -> dict:
    """The Responses API (`input_tokens_details`) and the Realtime API
    (`input_token_details`, with a modality split)."""
    usage = empty_usage()
    extra: dict = {}
    inputs = _as_dict(raw.get(input_key))
    outputs = _as_dict(raw.get(output_key))
    usage["input_tokens"] = _count(raw.get("input_tokens"))
    usage["output_tokens"] = _count(raw.get("output_tokens"))
    usage["total_tokens"] = _count(raw.get("total_tokens")) or usage["input_tokens"] + usage["output_tokens"]
    usage["cache_read_tokens"] = _count(inputs.get("cached_tokens"))
    usage["cache_creation_tokens"] = _count(inputs.get("cache_write_tokens"))
    usage["audio_input_tokens"] = _count(inputs.get("audio_tokens"))
    usage["audio_output_tokens"] = _count(outputs.get("audio_tokens"))
    usage["reasoning_tokens"] = _count(outputs.get("reasoning_tokens"))
    _collect(extra, {k: v for k, v in inputs.items() if k not in {"cached_tokens", "cache_write_tokens", "audio_tokens"}})
    _collect(extra, {k: v for k, v in outputs.items() if k not in {"audio_tokens", "reasoning_tokens"}})
    _collect(extra, {k: v for k, v in raw.items()
                     if k not in {"input_tokens", "output_tokens", "total_tokens", input_key, output_key}})
    return _with_extra(usage, extra)


def _from_anthropic(raw: dict) -> dict:
    """Anthropic's input_tokens leaves out the cache reads and writes; here
    they are part of input, as LangChain counts them."""
    usage = empty_usage()
    extra: dict = {}
    cache_read = _count(raw.get("cache_read_input_tokens"))
    lifetimes = _as_dict(raw.get("cache_creation"))
    by_lifetime = {_CACHE_LIFETIMES[k]: _count(v) for k, v in lifetimes.items() if k in _CACHE_LIFETIMES}
    cache_write = _count(raw.get("cache_creation_input_tokens")) or sum(by_lifetime.values())
    usage["cache_read_tokens"] = cache_read
    usage["cache_creation_tokens"] = cache_write
    usage["input_tokens"] = _count(raw.get("input_tokens")) + cache_read + cache_write
    usage["output_tokens"] = _count(raw.get("output_tokens"))
    usage["total_tokens"] = usage["input_tokens"] + usage["output_tokens"]
    usage["reasoning_tokens"] = _count(_as_dict(raw.get("output_tokens_details")).get("thinking_tokens"))
    for name, n in by_lifetime.items():
        _add(extra, name, n)
    _collect(extra, {k: v for k, v in lifetimes.items() if k not in _CACHE_LIFETIMES})
    _collect(extra, {k: v for k, v in _as_dict(raw.get("output_tokens_details")).items() if k != "thinking_tokens"})
    _collect(extra, {k: v for k, v in raw.items() if k not in {
        "input_tokens", "output_tokens", "cache_read_input_tokens", "cache_creation_input_tokens",
        "cache_creation", "output_tokens_details"}})
    return _with_extra(usage, extra)


def _from_gemini(raw: dict) -> dict:
    """Gemini counts the tool-use prompt and the thoughts apart from the
    prompt and the candidates; here they are part of input and output, as
    LangChain counts them. Audio comes from the modality split."""
    fields = {_snake(k): v for k, v in raw.items()}
    usage = empty_usage()
    extra: dict = {}
    tool_use = _count(fields.get("tool_use_prompt_token_count"))
    thoughts = _count(fields.get("thoughts_token_count"))
    candidates = _first_count(fields.get("candidates_token_count"), fields.get("response_token_count"))
    usage["input_tokens"] = _count(fields.get("prompt_token_count")) + tool_use
    usage["output_tokens"] = candidates + thoughts
    usage["total_tokens"] = _count(fields.get("total_token_count")) or usage["input_tokens"] + usage["output_tokens"]
    usage["cache_read_tokens"] = _count(fields.get("cached_content_token_count"))
    usage["reasoning_tokens"] = thoughts
    _add(extra, "tool_use_prompt_tokens", tool_use)

    prompt = _by_modality(fields.get("prompt_tokens_details"))
    output = _by_modality(fields.get("candidates_tokens_details") or fields.get("response_tokens_details"))
    usage["audio_input_tokens"] = prompt.pop("AUDIO", 0)
    usage["audio_output_tokens"] = output.pop("AUDIO", 0)
    for modality, n in prompt.items():
        if modality != "TEXT":
            _add(extra, f"{modality.lower()}_input_tokens", n)
    for modality, n in output.items():
        if modality != "TEXT":
            _add(extra, f"{modality.lower()}_output_tokens", n)

    handled = {
        "prompt_token_count", "candidates_token_count", "response_token_count", "total_token_count",
        "cached_content_token_count", "thoughts_token_count", "tool_use_prompt_token_count",
        "prompt_tokens_details", "candidates_tokens_details", "response_tokens_details",
    }
    for name, n in fields.items():
        if name not in handled and name.endswith("_token_count"):
            _add(extra, name[:-len("_token_count")] + "_tokens", _count(n))
    return _with_extra(usage, extra)


def _by_modality(details) -> dict:
    """Gemini's [{modality, token_count}] list as {"AUDIO": n, ...}."""
    totals: dict = {}
    for entry in details or []:
        entry = {_snake(k): v for k, v in _as_dict(entry).items()}
        modality = entry.get("modality")
        name = str(getattr(modality, "value", None) or getattr(modality, "name", None) or modality or "").upper()
        name = name.rsplit(".", 1)[-1]
        if name:
            totals[name] = totals.get(name, 0) + _count(entry.get("token_count"))
    return totals


def _raw_usage(message) -> dict:
    """The vendor's own usage object LangChain copied into a non-streamed
    reply's response_metadata: `token_usage` (OpenAI-compatible) or `usage`
    (Anthropic)."""
    metadata = getattr(message, "response_metadata", None) or {}
    for key in ("token_usage", "usage"):
        found = _as_dict(metadata.get(key))
        if found:
            return found
    return {}


def _collect(extra: dict, fields: dict) -> None:
    """Adds every integer field (and every integer inside a nested object,
    under its own name) to `extra`, but not fields that restate a bucket."""
    for name, value in fields.items():
        if name in _RESTATED:
            continue
        nested = _as_dict(value) if not isinstance(value, (int, float, str, bool, list)) else {}
        if nested:
            _collect(extra, nested)
        elif isinstance(value, int) and not isinstance(value, bool):
            _add(extra, name, value)


def _add(extra: dict, name: str, n: int) -> None:
    if n <= 0 or not _EXTRA_NAME.match(name):
        return
    if name not in extra and len(extra) >= _MAX_EXTRA:
        return
    extra[name] = extra.get(name, 0) + n


def _with_extra(usage: dict, extra: dict) -> dict:
    extra = {name: n for name, n in extra.items() if n > 0}
    if extra:
        usage[EXTRA] = extra
    return usage


def _without_tier(key: str):
    """A LangChain detail key without its service-tier prefix; None for the
    per-tier count LangChain derives (not a vendor bucket)."""
    if key in _SERVICE_TIERS:
        return None
    for tier in _SERVICE_TIERS:
        if key.startswith(f"{tier}_"):
            return key[len(tier) + 1:]
    return key


def _count(value) -> int:
    if isinstance(value, bool):
        return 0
    if isinstance(value, int):
        return max(value, 0)
    if isinstance(value, float) and value.is_integer():
        return max(int(value), 0)
    return 0


def _first_count(*values) -> int:
    for value in values:
        if value is not None:
            return _count(value)
    return 0


def _as_dict(value) -> dict:
    if value is None:
        return {}
    if isinstance(value, dict):
        return value
    dump = getattr(value, "model_dump", None)
    if callable(dump):
        try:
            dumped = dump()
            return dumped if isinstance(dumped, dict) else {}
        except Exception:
            return {}
    fields = getattr(value, "__dict__", None)
    return {k: v for k, v in fields.items() if not k.startswith("_")} if isinstance(fields, dict) else {}


_CAMEL = re.compile(r"(?<!^)(?=[A-Z])")


def _snake(name: str) -> str:
    return _CAMEL.sub("_", name).lower()
