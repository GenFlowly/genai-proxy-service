"""Text made safe to log, store or show: every key-shaped token becomes [redacted].

A vendor that refuses a key often quotes it, whole or elided ("sk-abc...wxyz",
"xa***yz"), an SDK error can print the request it sent (Authorization header
included), and an upstream a customer wired in as a tool may echo anything.
The same text then flows into logs, DBOS rows, run events and responses, so
it is scrubbed once, here, instead of at every call site. The Kotlin twin is
genai-proxy-server/utils/SecretRedaction.kt; keep the pattern lists in step.

Replaced, in this order: every `secrets` value verbatim; the value after a
credential label ("api_key: …", "Authorization: …", "x-api-key=…") or in a
credential query parameter ("?key=…"); `Bearer` tokens; JWTs; tokens with a
known key prefix; masked forms with a visible head or tail ("****abcd",
"ab***"); long runs of key characters. In `strict` mode (vendor error text
shown on its own) any run of 20+ key characters other than plain words goes;
otherwise (every log line) only runs that look like a secret and not like an
id: 32+ characters mixing cases and digits, so uuids, hex hashes and run ids
stay readable.
"""
from __future__ import annotations

import re

MARKER = "[redacted]"

# The cap for a vendor's message shown on its own, such as a toast's detail.
MAX_LENGTH = 200

# Strict mode cuts the input first, so a huge body costs no more than this.
MAX_INPUT = 4_000

# Shortest secret replaced verbatim; anything shorter is too likely to be an ordinary word.
MIN_SECRET_LENGTH = 8

_KEY = r"A-Za-z0-9_\-"

_LABELLED = re.compile(
    r"(?i)\b(authorization|x-api-key|x-goog-api-key|api[_-]?key|apikey|access[_-]?token|refresh[_-]?token"
    r"|client[_-]?secret|webhook[_-]?secret|token|secret|password|passwd)"
    r"(\"?'?\s*[:=]\s*\"?'?)(?:bearer\s+)?[^\s\"',;&}\]]+"
)
_QUERY_PARAM = re.compile(r"(?i)([?&][a-z_\-]*(?:key|token|secret|signature|sig)=)[^&\s\"'#]+")
_BEARER = re.compile(r"(?i)\bbearer\s+[A-Za-z0-9._~+/=\-]+")
_JWT = re.compile(r"\beyJ[A-Za-z0-9_\-]{8,}\.[A-Za-z0-9_\-]{8,}\.[A-Za-z0-9_\-]{8,}")
_VENDOR_PREFIXED = re.compile(
    r"(?<![A-Za-z0-9])(?:sk-|sk_|xai-|gsk_|pa-|AIza|hf_|tvly-|ek_|gfy_|fm2_|ghp_|github_pat_|xoxb-|xoxp-)"
    r"(?:[" + _KEY + r"*…]|\.{2,})++"
)
_MASKED_WITH_TAIL = re.compile(r"(?<![" + _KEY + r"])[" + _KEY + r"]*+(?:\*{2,}|…|\.{3,})[" + _KEY + r"]++")
_MASKED_WITH_HEAD = re.compile(r"(?<![" + _KEY + r"])[" + _KEY + r"]{2,}+\*{2,}+")
# Log lines carry markdown, whose bold is exactly two asterisks ("**For every pitch**"), so a
# masked key there needs three or more ("xa***yz", "sk-********abcd") or an ellipsis.
_MASKED_WITH_TAIL_LOG = re.compile(r"(?<![" + _KEY + r"])[" + _KEY + r"]*+(?:\*{3,}|…|\.{3,})[" + _KEY + r"]++")
_MASKED_WITH_HEAD_LOG = re.compile(r"(?<![" + _KEY + r"])[" + _KEY + r"]{2,}+\*{3,}+")
_LONG_RUN = re.compile(r"(?<![" + _KEY + r"+/])[" + _KEY + r"+/]{20,}+=*+")
_SECRET_RUN = re.compile(r"(?<![" + _KEY + r"+/])[" + _KEY + r"+/]{32,}+=*+")
_PLAIN_WORDS = re.compile(r"[a-z]+(?:[_/\-][a-z]+)+")
_UUID = re.compile(r"(?i)^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$")
_HEX = re.compile(r"(?i)^[0-9a-f_\-]+$")
_WHITESPACE = re.compile(r"\s+")
_TRAILING_FRAGMENT = re.compile(r"[^\s]*$")


def _looks_like_secret(run: str) -> bool:
    """A long run that mixes cases and digits is a token; an id (uuid, hex,
    `run_…`, `conv-…`, ALL_CAPS_NAME) is not."""
    if _UUID.match(run) or _HEX.match(run):
        return False
    has_lower = any(c.islower() for c in run)
    has_upper = any(c.isupper() for c in run)
    has_digit = any(c.isdigit() for c in run)
    return has_lower and has_upper and has_digit


def redact(text, *secrets, max_length: int | None = None, strict: bool = False) -> str | None:
    """`text` with every key-shaped token replaced by MARKER; None when nothing
    is left. Pass the key the vendor was given in `secrets` whenever the
    caller has it. `strict` is for vendor error text shown on its own: input
    cut at MAX_INPUT, any 20+ character key run masked, whitespace collapsed,
    output capped at `max_length` (MAX_LENGTH by default)."""
    if text is None:
        return None
    out = str(text)
    if not out.strip():
        return None
    if strict:
        if len(out) > MAX_INPUT:
            out = _TRAILING_FRAGMENT.sub("", out[:MAX_INPUT])
        if max_length is None:
            max_length = MAX_LENGTH
    for secret in secrets:
        if isinstance(secret, str) and len(secret) >= MIN_SECRET_LENGTH:
            out = out.replace(secret, MARKER)
    out = _LABELLED.sub(lambda m: f"{m.group(1)}{m.group(2)}{MARKER}", out)
    out = _QUERY_PARAM.sub(lambda m: f"{m.group(1)}{MARKER}", out)
    out = _BEARER.sub(f"Bearer {MARKER}", out)
    out = _JWT.sub(MARKER, out)
    out = _VENDOR_PREFIXED.sub(MARKER, out)
    out = (_MASKED_WITH_TAIL if strict else _MASKED_WITH_TAIL_LOG).sub(MARKER, out)
    out = (_MASKED_WITH_HEAD if strict else _MASKED_WITH_HEAD_LOG).sub(MARKER, out)
    if strict:
        out = _LONG_RUN.sub(lambda m: m.group(0) if _PLAIN_WORDS.fullmatch(m.group(0)) else MARKER, out)
        out = _WHITESPACE.sub(" ", out).strip()
    else:
        out = _SECRET_RUN.sub(lambda m: MARKER if _looks_like_secret(m.group(0)) else m.group(0), out)
    if max_length is not None:
        out = out[:max_length].strip()
    return out or None


def redact_value(value, *secrets):
    """`value` with every string inside it redacted: strings as is, dicts and
    lists walked, anything else returned unchanged. For structured log extras
    and event payloads."""
    if isinstance(value, str):
        return redact(value, *secrets) if value else value
    if isinstance(value, dict):
        return {k: redact_value(v, *secrets) for k, v in value.items()}
    if isinstance(value, (list, tuple)):
        return type(value)(redact_value(v, *secrets) for v in value)
    return value
