import asyncio
import json
import logging
import os
import re
import time
from dataclasses import dataclass
from datetime import datetime, timezone
from typing import Any

from langchain_core.messages import AIMessage, HumanMessage, SystemMessage, ToolMessage

from content_logging import LOG_USER_CONTENT, describe_error, redact
from encoding_library.observability import count, observe
from encoding_library.utils.paygo import PaygoRefusal
from encoding_library.utils.platform_keys import RATE_LIMITED, classify_exception, report_failure
from graph.credentials import (
    credentials_for,
    platform_key_credentials,
    provider_for_vendor,
    provider_label,
    resolve_credentials,
    stored_vendor_key,
)
from graph import approvals, context_fit, output_contract, parallel
from graph.ask_user_tool import ASK_USER_INSTRUCTION, ASK_USER_TOOL
from graph.llm_factory import THINKING_LEVELS, get_llm, thinking_level_for_asking
from graph.messages import CodedMessage
from graph.model_capabilities import max_output_tokens, supports_structured_output
from graph.reply_footer import render_reply_footer, with_reply_record
from graph.reply_text import reply_text
from graph.image_normalize import ImageLimits, ImageNormalizationError, limits_for_request, max_images_for_request
from graph.s3_images import image_data_url
from graph.state import RetrievalState
from graph.token_usage import EXTRA, add_extra, add_usage, usage_of
from graph.tools_runtime import specs_for

from ports import durability

logger = logging.getLogger(__name__)


def record_platform_key_llm_usage(*args, **kwargs):
    """encoding_library's usage writer, imported on first use: it opens DynamoDB."""
    from encoding_library.utils.usage_tracking import record_platform_key_llm_usage as record
    return record(*args, **kwargs)


class StepConfigError(CodedMessage, ValueError):
    """A step that can't run as configured; it fails the turn with this message."""


# --- LLM construction + invocation (shared by the stateless and durable paths) ---

# Vendors whose structured output is their response_format json_schema rather
# than a forced tool call. Asked for a forced tool call, grok-4.3 now and then
# writes the call out as text in its reply and makes none, so there is nothing
# to parse.
_JSON_SCHEMA_PROVIDERS = {"anthropic", "xai"}


def _build_llm_and_structured(
    provider, credentials, effective_model, max_tokens, llm_betas,
    tools_bound, tool_specs, tool_choice, response_schema,
    allow_thinking=False, thinking_level=None, temperature=None,
):
    """Build the chat model (with tools / structured-output binding) for one call.
    Shared verbatim by the inline /retrieve path and the durable step so both
    produce an identical model."""
    # Anthropic extended (adaptive) thinking. Two hard API constraints gate it
    # here: (1) forced tool use (tool_choice "any" / a named tool) is rejected
    # when thinking is on; (2) callers must additionally pass
    # allow_thinking=False when replaying an assistant tool-call turn that has
    # no thinking blocks (client-side tool-result continuations — we persist
    # tool_calls JSON, not thinking blocks). In-graph TOOL_EXECUTOR loops are
    # fine: their AIMessages keep the thinking blocks in state.
    # thinking_level is the node's normalized reasoning knob ("none"/"low"/
    # "medium"/"high") — mapped per vendor in get_llm; the gates above still
    # win, so a level can never re-enable thinking where the API rejects it.
    thinking = allow_thinking and tool_choice in (None, "auto")
    llm = get_llm(
        provider, credentials, effective_model, max_tokens,
        betas=llm_betas or None, thinking=thinking, thinking_level=thinking_level,
        temperature=temperature,
    )
    if tools_bound:
        bind_kwargs = {"tool_choice": tool_choice} if tool_choice else {}
        llm = llm.bind_tools(tool_specs, **bind_kwargs)
    structured_llm = None
    if response_schema:
        # include_raw keeps the AIMessage (usage_metadata) alongside the parsed
        # object. Anthropic and xAI use method="json_schema" (the vendor's
        # structured outputs: the reply's content is held to the schema; needs
        # a top-level title); others take the function-format spec.
        if provider in _JSON_SCHEMA_PROVIDERS:
            structured_llm = llm.with_structured_output(
                {"title": "structured_response", **response_schema},
                method="json_schema",
                include_raw=True,
            )
        else:
            structured_llm = llm.with_structured_output(
                {
                    "name": "structured_response",
                    "description": response_schema.get(
                        "description", "Respond with a single object in this exact JSON structure."
                    ),
                    "parameters": response_schema,
                },
                include_raw=True,
            )
    return llm, structured_llm


async def _invoke_llm(llm, structured_llm, messages):
    """Invoke the model, returning (response, parsed, parsing_error). Token
    streaming (on_chat_model_stream) surfaces through the outer astream_events on
    both paths — verified to survive inside a DBOS step."""
    if structured_llm is not None:
        wrapped = await structured_llm.ainvoke(messages)
        return wrapped["raw"], wrapped["parsed"], wrapped["parsing_error"]
    response = await llm.ainvoke(messages)
    return response, None, None


# Retry/backoff policy for the durable LLM step (P3). Retries transient vendor
# failures with exponential backoff; fails fast on non-retriable ones.
_LLM_STEP_MAX_ATTEMPTS = int(os.getenv("LLM_STEP_MAX_ATTEMPTS", "3"))
_LLM_STEP_INTERVAL_SEC = float(os.getenv("LLM_STEP_INTERVAL_SEC", "1.0"))
_LLM_STEP_BACKOFF_RATE = float(os.getenv("LLM_STEP_BACKOFF_RATE", "2.0"))
# A rate-limited call waits as long as the vendor asks before its next attempt,
# up to this; a longer ask fails the call at once, since an earlier attempt
# would only be refused again. The attempt limit above still holds.
_LLM_STEP_RATE_LIMIT_MAX_WAIT_SEC = float(os.getenv("LLM_STEP_RATE_LIMIT_MAX_WAIT_SEC", "15"))

# Fail-fast markers: retrying these wastes time (the proxy has no failover mid-run).
_LLM_NONRETRIABLE_MARKERS = (
    "authentication", "unauthorized", "invalid api key", "api key not valid",
    "invalid_api_key", "401", "403", "permission denied",
    *context_fit.TOO_LONG_MARKERS,
    "model_not_found", "does not exist", "not found", "404",
    "insufficient balance", "exceeded_current_quota", "billing", "suspended",
)
# Transient markers: brief spikes worth a backed-off retry.
_LLM_TRANSIENT_MARKERS = (
    "rate limit", "ratelimit", "429", "too many requests", "resource_exhausted",
    "timeout", "timed out", "connection", "econnreset", "connection reset",
    "temporarily unavailable", "overloaded", "unavailable", "503", "502", "500 internal",
)


# Set on a rate-limited error whose vendor asked for longer than the cap.
_WAIT_OVER_CAP = "vendor_wait_over_cap"


def _retriable(e: BaseException) -> bool:
    if isinstance(e, PaygoRefusal) or getattr(e, _WAIT_OVER_CAP, False):
        return False
    low = f"{type(e).__name__}: {e}".lower()
    if any(m in low for m in _LLM_NONRETRIABLE_MARKERS):
        return False
    return any(m in low for m in _LLM_TRANSIENT_MARKERS)


def _is_transient_llm_error(e: BaseException) -> bool:
    """should_retry predicate for the durable LLM step. Non-retriable markers win
    (checked first) so a hard quota/auth/context error never burns retries;
    unknown errors are treated as non-transient (conservative). A PAYGO
    refusal (a FREE cap, no platform key) is never retried, nor a rate limit
    whose vendor asked for longer than the cap."""
    transient = _retriable(e)
    if transient:
        logger.warning("Durable LLM step: transient error, will retry — %s", describe_error(e))
    return transient


_RETRY_IN = re.compile(r"(?:try again|retry) in ((?:\d+(?:\.\d+)?(?:ms|h|m|s))+)", re.IGNORECASE)
_RETRY_DELAY = re.compile(r"retryDelay['\"]?\s*:\s*['\"](\d+(?:\.\d+)?)s", re.IGNORECASE)
_DURATION_PART = re.compile(r"(\d+(?:\.\d+)?)(ms|h|m|s)")
_UNIT_SECONDS = {"ms": 0.001, "s": 1.0, "m": 60.0, "h": 3600.0}


def _vendor_wait_seconds(e: BaseException) -> float | None:
    """How long a rate-limited vendor asked to wait: its retry-after-ms or
    retry-after header, else the "try again in 10.777s" its message gives (all
    a Responses stream's error event carries), else Gemini's retryDelay. None
    when it asked nothing. Read before _drop_http_objects takes the response."""
    headers = getattr(getattr(e, "response", None), "headers", None)
    if headers is not None:
        for name, seconds_per_unit in (("retry-after-ms", 0.001), ("retry-after", 1.0)):
            try:
                value = float(headers.get(name))
            except (TypeError, ValueError):
                continue
            if value >= 0:
                return value * seconds_per_unit
    text = str(e)
    if match := _RETRY_IN.search(text):
        return sum(float(n) * _UNIT_SECONDS[unit] for n, unit in _DURATION_PART.findall(match.group(1)))
    if match := _RETRY_DELAY.search(text):
        return float(match.group(1))
    return None


def _step_attempt() -> tuple[int, int] | None:
    """(this attempt, out of) of the DBOS step running now, zero-based; None
    outside a step."""
    from dbos import DBOS

    status = DBOS.step_status
    if status is None or status.current_attempt is None or status.max_attempts is None:
        return None
    return status.current_attempt, status.max_attempts


async def _wait_as_the_vendor_asks(e: Exception, wait: float | None, provider: str) -> None:
    """Before DBOS retries a rate-limited call, waits out what the vendor asked
    for beyond DBOS's own backoff, so the next attempt isn't refused for being
    early. An ask above the cap fails the call now instead. A call that won't
    be retried (the last attempt, an error that isn't transient) waits for
    nothing. A Stop during the wait ends it: DBOS cancels the step."""
    attempt = _step_attempt()
    if wait is None or attempt is None or not _retriable(e) or classify_exception(e) != RATE_LIMITED:
        return
    current, attempts = attempt
    if current + 1 >= attempts:
        return
    if wait > _LLM_STEP_RATE_LIMIT_MAX_WAIT_SEC:
        setattr(e, _WAIT_OVER_CAP, True)
        count("llm_step_rate_limit_total", outcome="over_cap", vendor=provider)
        logger.info("Durable LLM step: %s asked to wait %.1fs, over the %.0fs cap; not retried",
                    provider, wait, _LLM_STEP_RATE_LIMIT_MAX_WAIT_SEC)
        return
    count("llm_step_rate_limit_total", outcome="waited", vendor=provider)
    observe("llm_step_rate_limit_wait_seconds", wait, vendor=provider)
    backoff = _LLM_STEP_INTERVAL_SEC * _LLM_STEP_BACKOFF_RATE ** current
    logger.info("Durable LLM step: %s asked to wait %.1fs; attempt %d of %d follows it",
                provider, wait, current + 2, attempts)
    if wait > backoff:
        await asyncio.sleep(wait - backoff)


# Exactly-once LLM step for the durable /runs path (P2). Registered only when DBOS
# is constructed; on the stateless /retrieve path it's never used. Credentials are
# resolved from DynamoDB INSIDE the step (never a step input/output), and a failed
# call's exception leaves without the HTTP request that carried them, so no secret
# is persisted to DBOS's system tables (DURABLE_AGENTS_DBOS_PLAN §5.5). On a
# crash/redeploy the memoized response replays instead of re-billing the vendor.
# retries_allowed + should_retry add bounded backoff on transient vendor failures
# (P3); a successful (possibly retried) call is still memoized exactly once.
# preemptible: a user Stop cancels the workflow, and DBOS then aborts the vendor
# call mid-stream (polled ~1s, from whichever machine runs it) instead of letting
# it bill to completion.
# A step inside a Parallel branch runs the same body at a step id its Parallel
# step reserved (graph/parallel.py), so concurrent branches replay in order.
_LLM_STEP_OPTIONS = {
    "name": "llm_invoke",
    "retries_allowed": True,
    "max_attempts": _LLM_STEP_MAX_ATTEMPTS,
    "interval_seconds": _LLM_STEP_INTERVAL_SEC,
    "backoff_rate": _LLM_STEP_BACKOFF_RATE,
    "should_retry": _is_transient_llm_error,
    "preemptible": True,
}


def _step_credentials(platform_key_id: str | None, provider: str, customer_id: str) -> dict:
    return platform_key_credentials(platform_key_id, provider) or resolve_credentials(customer_id, provider)


async def _llm_invoke_step(
    provider, customer_id, effective_model, max_tokens, llm_betas,
    tools_bound, tool_specs, tool_choice, response_schema, messages,
    allow_thinking=False, thinking_level=None, temperature=None, platform_key_id=None,
):
    # The platform key the turn runs on, when it is this step's vendor's; else the customer's key.
    credentials = await asyncio.to_thread(_step_credentials, platform_key_id, provider, customer_id)
    # A key the pool picked for a PAYGO customer runs its locked model.
    model = getattr(credentials, "model", None) or effective_model
    llm, structured_llm = _build_llm_and_structured(
        provider, credentials, model, max_tokens, llm_betas,
        tools_bound, tool_specs, tool_choice, response_schema,
        allow_thinking=allow_thinking, thinking_level=thinking_level,
        temperature=temperature,
    )
    try:
        response, parsed, parsing_error = await _invoke_llm(llm, structured_llm, messages)
    except Exception as e:
        _pooled_call_failed(credentials, e)
        wait = _vendor_wait_seconds(e)
        _drop_http_objects(e)
        await _wait_as_the_vendor_asks(e, wait, provider)
        raise
    _record_pooled_call(credentials, provider, model, response)
    out = {"response": response, "parsed": parsed, "parsing_error": parsing_error}
    if model != effective_model:
        out["model"] = model
    return out


_PLAIN_ERROR_FIELDS = (str, bytes, int, float, bool, type(None), dict, list, tuple)


def _drop_http_objects(e: Exception) -> None:
    """A vendor SDK's exception keeps the HTTP request it sent, whose headers
    carry the API key, and the response (which holds that request too). DBOS
    pickles a failed step's exception into operation_outputs, and a run that
    ends in error into workflow_status, so the step drops every field that
    isn't plain data before the exception leaves it (DURABLE_AGENTS_DBOS_PLAN
    §5.5). The class and the message stay: they are all the retry check and
    the user-facing error read."""
    fields = getattr(e, "__dict__", None)
    if fields:
        for name, value in list(fields.items()):
            if not isinstance(value, _PLAIN_ERROR_FIELDS):
                fields[name] = None
    if any(not isinstance(a, _PLAIN_ERROR_FIELDS) for a in e.args):
        e.args = tuple(a if isinstance(a, _PLAIN_ERROR_FIELDS) else type(a).__name__ for a in e.args)


def _record_pooled_call(credentials, provider: str, model: str | None, response) -> None:
    """A call on a platform key this process's pool picked goes on that key's
    usage (SystemApiKeyUsage): the proxy never learns which key it was. The
    customer's usage and cap counters come from the run's usage, which the
    proxy writes, and a key the proxy named is the proxy's to record."""
    key_id = getattr(credentials, "platform_key_id", None)
    if not key_id or not model:
        return
    usage = usage_of(response)
    record_platform_key_llm_usage(
        key_id, stored_vendor_key(provider), model, usage["input_tokens"], usage["output_tokens"],
        usage["cache_read_tokens"], usage["cache_creation_tokens"],
    )


def _pooled_call_failed(credentials, error: BaseException) -> None:
    """A vendor 401 on a key the pool picked marks it INVALID, a 429 cools it
    down, so the next pick moves on. The proxy reacts for the keys it names."""
    key_id = getattr(credentials, "platform_key_id", None)
    if key_id:
        report_failure(key_id, error, "a generation")


if durability.dbos_constructed():
    from dbos import DBOS

    _durable_llm_invoke = DBOS.step(**_LLM_STEP_OPTIONS)(_llm_invoke_step)
else:
    _durable_llm_invoke = None


def _dbos_active() -> bool:
    """True only while executing inside a DBOS workflow (the durable /runs path)."""
    if _durable_llm_invoke is None:
        return False
    from dbos import DBOS
    return DBOS.workflow_id is not None


def _build_context(results: list) -> str:
    if not results:
        return "No relevant context found."
    parts = []
    for i, r in enumerate(results, 1):
        entity = r.get("entity", {})
        title = entity.get("title") or entity.get("subject", "")
        note = entity.get("note_value", "")
        parts.append(f"[{i}] {title}\n{note}".strip())
    return "\n\n".join(parts)


def _build_chunks_text(results: list) -> str:
    return "\n".join(
        f"[{i}] {r['entity'].get('note_value') or r['entity'].get('title', '')}"
        for i, r in enumerate(results)
    )


# Travels inside {web_context} so it reaches whichever node renders it — the
# response generator's system prompt is customer-controlled and can't be
# amended per-node. Override or disable via WEB_SEARCH config
# "citation_instruction" ("" disables).
_DEFAULT_CITATION_INSTRUCTION = (
    "When your answer uses information from the sources above, cite them inline "
    "with bracketed numbers matching the source list, e.g. [1] or [2][3]."
)


# Every answer gets this, tool or not: a citation from the model's own knowledge
# has no tool source to point at, so it brings its own line, which the stream
# turns into a source (graph/knowledge_references.py).
_KNOWLEDGE_CITATION_INSTRUCTION = (
    "If you cite a claim that comes from your own knowledge rather than from a tool "
    "result, put a bracketed number such as [4] right after the claim in the text, "
    "numbered after any source numbers a tool gave you. Then end your answer with "
    "one line per such citation, in exactly this form: `[4]: Author(s), Title, "
    "Publication, Year`. Every citation needs both the number in the text and its "
    "line at the end. Put no heading above those lines and write no other Sources "
    "or References section: the application shows them in its source list."
)


def _build_web_context(results: list, answer: str | None, citation_instruction: str | None = None) -> str:
    if not results and not answer:
        return "No web search results available."
    parts = []
    if answer:
        parts.append(f"Web search summary: {answer}")
    for i, r in enumerate(results, 1):
        title = r.get("title", "")
        url = r.get("url", "")
        content = r.get("content", "")
        parts.append(f"[{i}] {title} ({url})\n{content}".strip())
    if results:
        instruction = _DEFAULT_CITATION_INSTRUCTION if citation_instruction is None else citation_instruction
        if instruction:
            parts.append(instruction)
    return "\n\n".join(parts)


def _make_system(text: str, cache: bool) -> SystemMessage:
    if cache:
        return SystemMessage(content=[{"type": "text", "text": text, "cache_control": {"type": "ephemeral"}}])
    return SystemMessage(content=text)


def _make_human(content, cache: bool) -> HumanMessage:
    """content is either a plain string or a list of multimodal blocks."""
    if not cache:
        return HumanMessage(content=content)
    if isinstance(content, str):
        return HumanMessage(content=[{"type": "text", "text": content, "cache_control": {"type": "ephemeral"}}])
    # Block list: Anthropic wants cache_control on the last block of the prefix
    blocks = [dict(b) for b in content]
    if blocks:
        blocks[-1] = {**blocks[-1], "cache_control": {"type": "ephemeral"}}
    return HumanMessage(content=blocks)


@dataclass(frozen=True)
class RequestImagePlan:
    """How this request's images are sent: per-image limits, the oldest
    history attachments left out because the request can't carry them all,
    and how many images it carries."""
    limits: ImageLimits
    omitted: frozenset = frozenset()
    count: int = 0


_OMITTED_IMAGE_NOTE = "[earlier image omitted to fit the model's request size limit]"


def plan_request_images(state: dict, provider: str | None, with_history: bool) -> RequestImagePlan:
    """Every image sent — the current turn's, replayed history's and tool
    results' (Claude-only, see _tool_messages) — shares the vendor's request
    size limit. If there are more than the vendor can take
    (max_images_for_request), the OLDEST history attachments are replaced by a
    text note, in blocks; current-turn and tool-result images are always sent."""
    current = len(state.get("query_images") or [])
    tool_results = list(state.get("query_tool_results") or [])
    history_keys: list[str] = []
    if with_history:
        history = state.get("conversation_history") or []
        for turn in history[:-1]:
            if turn.get("role", "user") == "user":
                history_keys.extend(img.get("s3_key", "") for img in (turn.get("images") or []))
                tool_results.extend(turn.get("tool_results") or [])
    tool_images = 0
    if (provider or "").lower() == "anthropic":
        tool_images = sum(
            1 for r in tool_results for img in (r.get("images") or []) if not img.get("omitted")
        )
    cap = max_images_for_request(provider)
    overflow = len(history_keys) - max(0, cap - current - tool_images)
    omitted: frozenset = frozenset()
    if overflow > 0:
        # Leave out whole blocks of a quarter of the cap: the replayed history
        # (and so the vendor's prompt cache over it) then only changes every
        # few image turns instead of on each one.
        step = max(1, cap // 4)
        omitted = frozenset(history_keys[: min(len(history_keys), -(-overflow // step) * step)])
    count = current + tool_images + len(history_keys) - len(omitted)
    return RequestImagePlan(limits_for_request(provider, count), omitted, count)


async def _image_blocks(images: list, strict: bool, limits: ImageLimits | None = None,
                        omitted: frozenset = frozenset()) -> list:
    """
    Resolve [{s3_key, media_type}, ...] into data-URL image blocks. The
    image_url form is normalized by langchain-anthropic/-openai/-google-genai
    into each provider's native image format, so one shape covers all vendors.

    Uploads may be any image type/size: image_data_url sniffs the real format
    and converts/downscales within `limits` (request_image_limits; see
    graph/image_normalize.py), so the data URL carries the media type of the
    bytes actually sent — the declared img["media_type"] is not trusted. The
    URL string is shared with every other request sending the image.

    strict=True (current turn): a failure fails the request; an
    ImageNormalizationError message reaches the user verbatim (streaming.py).
    strict=False (history replay): failed images degrade to a text note.
    """
    if limits is None:
        limits = limits_for_request(None, len(images or []))
    blocks = []
    for img in images or []:
        s3_key = img.get("s3_key", "")
        if s3_key in omitted:
            blocks.append({"type": "text", "text": _OMITTED_IMAGE_NOTE})
            continue
        try:
            blocks.append({"type": "image_url", "image_url": {"url": await image_data_url(s3_key, limits)}})
        except Exception as e:
            log = logger.warning if isinstance(e, ImageNormalizationError) else logger.error
            log("Failed to prepare attachment image %s: %s", s3_key, e)
            if strict:
                raise
            blocks.append({"type": "text", "text": "[attached image unavailable]"})
    return blocks


def _user_content(text: str, image_blocks: list):
    """Plain string when there are no images, otherwise text + image blocks."""
    if not image_blocks:
        return text
    return [{"type": "text", "text": text}, *image_blocks]


async def _file_blocks(files: list, provider: str, model: str | None, image_plan: RequestImagePlan) -> list:
    """
    Resolve current-turn document attachments (PDFs) into content blocks,
    choosing the representation the chosen model can consume (see
    graph/model_capabilities and graph/pdf_input):

      * pdf_input → one native vendor document block carrying the raw PDF;
      * else vision → each page rendered to an image block (reuses the image
        pipeline's per-vendor limits);
      * else → the extracted text as a text block.

    Strict (current turn only — history files replay as a note): a PdfInputError
    propagates and the request fails with a user-facing attachment message, the
    same contract as a current-turn image that can't be decoded.
    """
    if not files:
        return []
    from graph import pdf_input
    from graph.model_capabilities import model_capabilities

    caps = model_capabilities(provider, model)
    blocks: list = []
    for f in files:
        s3_key = f.get("s3_key", "")
        media_type = f.get("media_type", "")
        filename = f.get("filename")
        if media_type != "application/pdf":
            # Only PDFs are wired today; anything else was gated at the proxy,
            # but degrade visibly rather than silently dropping it.
            blocks.append({"type": "text", "text":
                           f"[Attached file {filename or ''} ({media_type}) is not a supported type and was not read.]"})
            continue
        if caps.pdf_input:
            blocks.append(await pdf_input.native_pdf_block(provider, s3_key, filename))
        elif caps.vision:
            blocks.extend(await pdf_input.pdf_page_image_blocks(s3_key, provider, other_images=image_plan.count))
        else:
            blocks.append({"type": "text", "text": await pdf_input.pdf_extracted_text(s3_key, filename)})
    return blocks


def _history_file_note(files: list) -> str:
    """A one-line reminder that documents were attached on a past turn — they
    are NOT re-sent in full every turn (a PDF would blow the token budget)."""
    names = [(f.get("filename") or "document.pdf") for f in (files or [])]
    if not names:
        return ""
    return (f"[Earlier in this conversation you attached: {', '.join(names)}. "
            "Ask the user to resend it if you need to read it again.]")


# Beta header each Anthropic-native tool version requires. A tool's options may
# carry an explicit "anthropic_beta" to override/extend this mapping.
_NATIVE_TOOL_BETAS = {
    "computer_20250124": "computer-use-2025-01-24",
    "bash_20250124": "computer-use-2025-01-24",
    "computer_20241022": "computer-use-2024-10-22",
    "text_editor_20241022": "computer-use-2024-10-22",
    "bash_20241022": "computer-use-2024-10-22",
}


def _build_tool_specs(tools: list, provider: str) -> tuple[list, list]:
    """
    Convert API tool definitions into bind_tools specs. Returns (specs, betas).

    Function tools (no `type`) become OpenAI function-tool dicts — LangChain
    accepts that one format on all three vendor classes. Native tools (`type`
    set, e.g. computer_20250124) pass through untranslated with their options
    merged in; they are Anthropic-only and may require a beta header.
    """
    specs, betas = [], []
    for t in tools:
        native_type = t.get("type")
        if native_type and native_type != "function":
            if provider != "anthropic":
                raise ValueError(
                    f"Native tool type '{native_type}' is supported on Anthropic (Claude) only"
                )
            spec = {"type": native_type, "name": t["name"], **(t.get("options") or {})}
            beta = spec.pop("anthropic_beta", None) or _NATIVE_TOOL_BETAS.get(native_type)
            if beta and beta not in betas:
                betas.append(beta)
            specs.append(spec)
        else:
            specs.append({
                "type": "function",
                "function": {
                    "name": t["name"],
                    "description": t.get("description", ""),
                    "parameters": t.get("parameters") or {"type": "object", "properties": {}},
                },
            })
    return specs, betas


def _normalize_tool_choice(tool_choice: str | None) -> str | None:
    """Map the API's tool_choice to LangChain's cross-provider vocabulary."""
    if not tool_choice or tool_choice == "auto":
        return "auto" if tool_choice else None
    if tool_choice in ("required", "any"):
        return "any"  # LangChain normalizes "any" per provider ("required" on OpenAI)
    return tool_choice  # a specific tool name


def _history_ai_message(content: str, tool_calls: list, cache: bool) -> AIMessage:
    """Assistant turn that made tool calls — rebuilt so vendors see native tool-use blocks."""
    normalized = [
        {"name": c.get("name", ""), "args": c.get("args") or {}, "id": c.get("id", ""), "type": "tool_call"}
        for c in tool_calls
    ]
    if cache and content:
        return AIMessage(
            content=[{"type": "text", "text": content, "cache_control": {"type": "ephemeral"}}],
            tool_calls=normalized,
        )
    return AIMessage(content=content or "", tool_calls=normalized)


def _with_cache_marker(message):
    """The message with an Anthropic cache marker on its last content block,
    or None when it has no content to carry one (an assistant turn that only
    calls tools)."""
    content = message.content
    if isinstance(content, str):
        if not content:
            return None
        blocks = [{"type": "text", "text": content}]
    elif isinstance(content, list) and content:
        blocks = [dict(b) if isinstance(b, dict) else {"type": "text", "text": str(b)} for b in content]
    else:
        return None
    blocks[-1] = {**blocks[-1], "cache_control": {"type": "ephemeral"}}
    return message.model_copy(update={"content": blocks})


def _mark_newest(messages: list) -> None:
    """Puts a cache marker on the newest message (the current turn, or the
    last tool result once a tool loop runs), so each round of a turn reads the
    rounds before it from the cache instead of paying for them again. With the
    system prompt's and the last history turn's markers that makes three of
    Anthropic's four."""
    for i in range(len(messages) - 1, 0, -1):
        if isinstance(messages[i], SystemMessage):
            continue
        marked = _with_cache_marker(messages[i])
        if marked is not None:
            messages[i] = marked
            return


# The recalled memories travel inside the current user message, wrapped in this
# tag; the activity log strips it to show the person's own words as the prompt.
RECALLED_MEMORIES_TAG = "recalled_memories"
_RECALLED_MEMORIES_RE = re.compile(
    rf"^<{RECALLED_MEMORIES_TAG}>\n.*?\n</{RECALLED_MEMORIES_TAG}>\n\n", re.DOTALL
)
# The previous reply's record (graph/reply_footer.py) rides after the recalled
# memories and before the person's text.
_REPLY_RECORD_RE = re.compile(r"^<reply_record>\n.*?\n</reply_record>\n\n", re.DOTALL)


def with_recalled_memories(text: str, block: str) -> str:
    """The current message's text with the recalled memories in front. They
    change with every message, so they ride here, after the cached prefix,
    rather than in the system prompt; the proxy stores the person's text alone,
    so later turns' history never carries them."""
    if not block:
        return text
    return (
        f"<{RECALLED_MEMORIES_TAG}>\n"
        "Added by the app, not written by the user.\n"
        f"{block}\n"
        f"</{RECALLED_MEMORIES_TAG}>\n\n{text}"
    )


def strip_app_notes(text: str) -> tuple[str, bool]:
    """(text without the app's leading notes, whether recalled memories were
    among them). The notes are the recalled-memories block and the previous
    reply's record; what is left is the person's own text."""
    stripped, n = _RECALLED_MEMORIES_RE.subn("", text or "", count=1)
    stripped = _REPLY_RECORD_RE.sub("", stripped, count=1)
    return stripped, bool(n)


def count_answer_cache(usage: dict, provider: str, recalled: bool) -> None:
    """The answering call's input and cache-read tokens, by vendor and by
    whether recalled memories rode on the message: the prompt-cache read share
    panel divides the two."""
    labels = {"vendor": provider, "recalled": "yes" if recalled else "no"}
    if usage.get("input_tokens"):
        count("llm_answer_cache_tokens_total", usage["input_tokens"], direction="input", **labels)
    if usage.get("cache_read_tokens"):
        count("llm_answer_cache_tokens_total", usage["cache_read_tokens"], direction="cache_read", **labels)


def memory_parts(state: dict) -> tuple[str, str]:
    """(core block for the system prompt, recalled block for the current
    message). A checkpoint written before the MEMORY node split its block has
    only memories_block; that keeps riding on the persona as it did."""
    core = state.get("core_memories_block")
    recalled = state.get("recalled_memories_block")
    if core is None and recalled is None:
        return state.get("memories_block") or "", ""
    return core or "", recalled or ""


async def _tool_messages(tool_results: list, provider: str, limits: ImageLimits | None = None) -> list:
    """
    Build ToolMessages, resolving any attached images (e.g. computer-use
    screenshots) into content blocks. Images arrive as base64 data or an S3 key;
    `omitted` entries are historical screenshots stripped at persistence time.
    Image blocks are Anthropic-only — other providers get a text placeholder.
    """
    if limits is None:
        limits = plan_request_images({"query_tool_results": tool_results}, provider, with_history=False).limits
    out = []
    for r in tool_results or []:
        text = r.get("content", "")
        images = r.get("images") or []
        if not images:
            out.append(ToolMessage(content=text, tool_call_id=r.get("tool_call_id", "")))
            continue
        blocks: list = [{"type": "text", "text": text}] if text else []
        for img in images:
            if img.get("omitted"):
                blocks.append({"type": "text", "text": "[screenshot omitted from history]"})
                continue
            if provider != "anthropic":
                blocks.append({"type": "text", "text": "[image tool result omitted — images in tool results are Claude-only]"})
                continue
            data = img.get("data")
            if data:
                url = f"data:{img.get('media_type') or 'image/png'};base64,{data}"
            elif img.get("s3_key"):
                try:
                    # Normalized like attachments; the media type is the sniffed one.
                    url = await image_data_url(img["s3_key"], limits)
                except Exception as e:
                    logger.error("Failed to fetch tool-result image %s: %s", img.get("s3_key"), e)
                    blocks.append({"type": "text", "text": "[image unavailable]"})
                    continue
            else:
                continue
            blocks.append({"type": "image_url", "image_url": {"url": url}})
        out.append(ToolMessage(content=blocks or "", tool_call_id=r.get("tool_call_id", "")))
    return out


def _content_summary(content) -> str:
    """Log-safe rendering: image blocks become placeholders, never base64."""
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        parts = []
        for b in content:
            if isinstance(b, dict) and b.get("type") == "image_url":
                parts.append("<image>")
            elif isinstance(b, dict):
                parts.append(str(b.get("text", b)))
            else:
                parts.append(str(b))
        return " ".join(parts)
    return str(content)


def _make_ai(text: str, cache: bool) -> AIMessage:
    if cache:
        return AIMessage(content=[{"type": "text", "text": text, "cache_control": {"type": "ephemeral"}}])
    return AIMessage(content=text)


# State fields nodes may write into directly; any other output_key routes into
# the free-form `scratch` channel, readable from later templates/conditions.
_DIRECT_OUTPUT_KEYS = {
    "generated_response",
    "rewritten_query",
    "ranked_results",
    "retrieval_results",
    "query_intent",
    "needs_rewrite",
    "needs_more_context",
    "web_search_results",
    "web_search_answer",
    "error",
    "tool_calls",
}


# Prompt/response excerpts surfaced in the client's thinking panel.
_TRACE_TEXT_LIMIT = 1500

# Max rounds of a tool-calling step when neither its config nor its graph
# sets one (the graph's maxIterations default).
DEFAULT_MAX_ROUNDS = 10

# Rounds before the last that carry the wrap-up line: with max 8, rounds 6
# and 7 say to wrap up and round 8 answers without tools.
_WRAP_UP_ROUNDS = 2


def round_line(round_no: int, max_rounds: int) -> str:
    """The line a tool-calling step's system prompt carries in each round."""
    line = f"This is round {round_no} of {max_rounds}."
    if round_no >= max_rounds:
        return (
            f"{line} It is the last round, so tools are off: give your best "
            "final answer now from what you already have, and say plainly "
            "what you could not verify."
        )
    if round_no >= max_rounds - _WRAP_UP_ROUNDS:
        left = max_rounds - 1 - round_no
        if left == 0:
            more = "this is the last round in which you can call tools; next round you must"
        else:
            more = f"you can call tools in this round and {left} more; after that you must"
        return f"{line} Start wrapping up: {more} answer with what you have."
    return line


_ROUND_LINE_RE = re.compile(r"This is round \d+ of \d+\.")

# OpenAI takes a system message after the conversation, so the round line goes
# there. Anthropic and Gemini take only a leading system prompt, and Grok reads
# a late one as the person's words, so for them it is a user message that says
# it isn't the person's, sent only once it asks for something: unmarked, a
# model translated "This is round 1 of 40." or quoted it back to the person.
_LATE_SYSTEM_PROVIDERS = frozenset({"openai"})
_ROUND_NOTE = (
    "[A note from the agent loop, not from the person. Don't reply to it, "
    "translate it or mention it.] "
)


def round_message(provider: str, round_no: int, max_rounds: int):
    """The round line as the message that follows the step's prompt, or None
    when a vendor without late system messages has nothing to act on yet."""
    line = round_line(round_no, max_rounds)
    if provider in _LATE_SYSTEM_PROVIDERS:
        return SystemMessage(content=line)
    if round_no < max_rounds - _WRAP_UP_ROUNDS:
        return None
    return HumanMessage(content=_ROUND_NOTE + line)


def is_round_line(text: str) -> bool:
    """True for a round_message's text: it follows the step's prompt in every
    round, so the activity log looks past it for the prompt itself."""
    text = text or ""
    return bool(_ROUND_LINE_RE.match(text.removeprefix(_ROUND_NOTE)))


# The fewest output tokens a step may ask for: OpenAI's Responses API (the
# gpt-5 family) refuses fewer than 16, so every vendor gets at least this.
MIN_STEP_MAX_TOKENS = 16


def step_max_tokens(config: dict, state: dict, provider: str, model: str | None) -> int | None:
    """The output limit of a step's calls: its own max_tokens (the editor's
    "Max output tokens"), at least MIN_STEP_MAX_TOKENS and never more than its
    model can write, else the request's."""
    own = config.get("max_tokens")
    if own is None or isinstance(own, bool):
        return state.get("llm_max_tokens", 4096)
    try:
        own = int(own)
    except (TypeError, ValueError):
        logger.warning("Step max_tokens %r is not a number — the request's limit applies", own)
        return state.get("llm_max_tokens", 4096)
    cap = max_output_tokens(provider, model)
    return max(MIN_STEP_MAX_TOKENS, min(own, cap) if cap else own)


def _subagent_listing(state: dict) -> str:
    """The 'available agent types' block appended to the system prompt when
    spawn_agent is bound — the model dispatches by reading these descriptions
    (profiles are data in the TOOL_EXECUTOR node config; the built-in general
    profile is always available)."""
    from graph.subagent import GENERAL_PROFILE

    profiles: list = []
    library_only = False
    for cfg in (state.get("node_configs") or {}).values():
        if isinstance(cfg, dict) and (cfg.get("subagents") or cfg.get("library_helpers_only")):
            profiles = [p for p in cfg.get("subagents") or [] if isinstance(p, dict) and p.get("name")]
            library_only = bool(cfg.get("library_helpers_only"))
            break
    if not library_only and not any(p.get("name") == "general" for p in profiles):
        profiles = [GENERAL_PROFILE, *profiles]
    lines = "\n".join(f"- {p['name']}: {p.get('description', '')}" for p in profiles)
    return (
        "\n\nYou can delegate self-contained tasks with the spawn_agent tool. "
        f"Available agent types:\n{lines}"
    )


# ── Loop-message compaction (agent loops that outgrow the context window) ────
#
# When a turn's accumulated tool exchanges (loop_messages) pass a token
# threshold, the OLDER rounds are folded into one LLM-written summary — kept in
# scratch so the fold happens once per threshold crossing, not per iteration —
# and only the summary plus the newest round(s) are replayed to the model.
# Whole rounds (assistant turn + its tool results) are folded as a unit, so
# tool_call_id pairing in what remains is intact by construction. The
# summarization call runs through the durable LLM step on /runs (exactly-once
# billed); on failure the round degrades to clipped tool results rather than
# crashing mid-run, and the fold is retried next iteration.

_DEFAULT_COMPACTION_THRESHOLD_TOKENS = 40_000
_COMPACTION_MAX_TOKENS = 1500
# Rough chars→tokens for threshold checks; precision is not load-bearing.
_CHARS_PER_TOKEN = 4

COMPACTION_SYSTEM = (
    "You compress an AI agent's tool-use history so the agent can keep "
    "working with less context. Write a dense, factual summary (under 800 "
    "words) that preserves: every finding and fact, with its inline [n] "
    "citation markers and source URLs; decisions made and why; open questions "
    "and dead ends; scratch file paths mentioned (fs paths); and what each "
    "remaining task needs. Drop raw payloads, boilerplate, and repetition. "
    "Output only the summary."
)

_SUMMARY_PREFIX = "[Summary of my earlier tool activity this turn]\n"


def _estimate_tokens(messages: list[dict], extra: str = "") -> int:
    chars = sum(len(m.get("content") or "") + 40 for m in messages) + len(extra)
    return chars // _CHARS_PER_TOKEN


def _serialize_rounds(prior_summary: str, messages: list[dict]) -> str:
    parts = []
    if prior_summary:
        parts.append(f"Previous summary (fold its content in):\n{prior_summary}")
    for m in messages:
        if m.get("role") == "assistant":
            calls = ", ".join(
                f"{c.get('name')}({json.dumps(c.get('args') or {}, default=str)})"
                for c in m.get("tool_calls") or []
            )
            parts.append(f"ASSISTANT: {m.get('content') or ''}\nCALLED: {calls}")
        else:
            parts.append(f"TOOL RESULT: {(m.get('content') or '')[:6000]}")
    return "\n\n".join(parts)


def filed_by_model(usage: dict, state: dict, provider: str, model: str | None) -> dict:
    """A call on another model than the turn's is also filed under that model
    in `by_model`, so the proxy prices those tokens at its rates."""
    turn = (state.get("turn_provider") or state.get("llm_provider"), state.get("turn_model") or state.get("llm_model"))
    if not model or (provider, model) == turn:
        return usage
    return {**usage, "by_model": {f"{provider}/{model}": dict(usage)}}


def add_call_usage(usage: dict, reply) -> None:
    """Adds one more call of the step's own model to `usage`: to the totals,
    and to that model's part when it was filed under `by_model`."""
    more = usage_of(reply)
    for part in [usage, *(usage.get("by_model") or {}).values()]:
        for key, n in more.items():
            part[key] = add_extra(part.get(key), n) if key == EXTRA else part.get(key, 0) + n


async def _summarize_for_compaction(
    state: dict, config: dict, serialized: str, use_durable: bool
) -> tuple[str, dict]:
    """One summarization LLM call. Returns (summary_text, usage); raises on
    failure — the caller owns degradation."""
    provider = state["llm_provider"]
    model = config.get("compaction_model") or state.get("llm_model")
    messages = [
        SystemMessage(content=COMPACTION_SYSTEM),
        HumanMessage(content=serialized),
    ]
    llm_start = time.perf_counter()
    try:
        if use_durable:
            out = await _durable_llm_invoke(
                provider, state["customer_id"], model, _COMPACTION_MAX_TOKENS,
                [], False, [], None, None, messages, platform_key_id=state.get("platform_key_id"),
            )
            response = out["response"]
        else:
            creds = await asyncio.to_thread(credentials_for, state)
            model = getattr(creds, "model", None) or model
            llm = get_llm(provider, creds, model, _COMPACTION_MAX_TOKENS)
            try:
                response = await llm.ainvoke(messages)
            except Exception as e:
                _pooled_call_failed(creds, e)
                raise
            _record_pooled_call(creds, provider, model, response)
    except Exception:
        count("llm_request_total", status="error", vendor=provider, model=model,
              source=state.get("request_source") or "conversation", operation="compaction")
        raise
    count("llm_request_total", status="ok", vendor=provider, model=model,
          source=state.get("request_source") or "conversation", operation="compaction")
    observe("llm_request_duration_seconds", time.perf_counter() - llm_start, vendor=provider)
    return reply_text(response.content), usage_of(response)


async def _compact_loop_messages(
    state: dict, config: dict, loop_msgs: list[dict], use_durable: bool
) -> tuple[list[dict], dict, dict | None]:
    """Returns (messages_to_replay, scratch_update, compaction_usage)."""
    prior = (state.get("scratch") or {}).get("compaction") or {}
    upto = int(prior.get("upto") or 0)
    summary = prior.get("summary") or ""
    if upto > len(loop_msgs):
        # Defensive: scratch from an inconsistent state — ignore it.
        upto, summary = 0, ""
    active = loop_msgs[upto:]

    def with_summary(messages: list[dict]) -> list[dict]:
        if not summary:
            return messages
        return [
            {"role": "assistant", "content": _SUMMARY_PREFIX + summary, "tool_calls": []},
            *messages,
        ]

    threshold = int(
        config.get("compaction_threshold_tokens") or _DEFAULT_COMPACTION_THRESHOLD_TOKENS
    )
    if _estimate_tokens(active, summary) < threshold:
        return with_summary(active), {}, None

    # Newest round stays verbatim; everything before it is folded.
    last_assistant = max(
        (i for i, m in enumerate(active) if m.get("role") == "assistant"),
        default=None,
    )
    if not last_assistant:  # None, or 0 == the newest round is all there is
        return with_summary(active), {}, None
    to_fold, keep = active[:last_assistant], active[last_assistant:]

    try:
        new_summary, usage = await _summarize_for_compaction(
            state, config, _serialize_rounds(summary, to_fold), use_durable
        )
        count("agent_compaction_total", status="ok")
    except Exception as e:
        count("agent_compaction_total", status="error")
        logger.error("Compaction summarization failed — degrading to clipping: %s", e)
        clipped = [
            {**m, "content": f"{(m.get('content') or '')[:400]} …[truncated]"}
            if m.get("role") == "tool" and len(m.get("content") or "") > 400
            else m
            for m in to_fold
        ]
        # No scratch update: the fold is retried on the next iteration.
        return with_summary(clipped + keep), {}, None

    logger.info(
        "Compaction: folded %d loop message(s) into a %d-char summary",
        len(to_fold), len(new_summary),
    )
    replay = [
        {"role": "assistant", "content": _SUMMARY_PREFIX + new_summary.strip(), "tool_calls": []},
        *keep,
    ]
    return replay, {"compaction": {"summary": new_summary.strip(), "upto": upto + last_assistant}}, usage


def _run_id(state: RetrievalState) -> str:
    """The durable run's id (its checkpoint thread), else the turn's."""
    try:
        from langgraph.config import get_config
        thread = (get_config().get("configurable") or {}).get("thread_id")
    except RuntimeError:
        thread = None
    return str(thread or state.get("turn_id") or "")


def _trace_entry(node_label: str, prompt: str, response) -> dict:
    text = response if isinstance(response, str) else json.dumps(response, default=str)
    return {"trace": [{
        "node": node_label,
        "prompt": (prompt or "")[:_TRACE_TEXT_LIMIT],
        "response": (text or "")[:_TRACE_TEXT_LIMIT],
    }]}


def _route_output(key, value) -> dict:
    """State-update dict for one output: first-class field or scratch entry."""
    if key in _DIRECT_OUTPUT_KEYS:
        return {key: value}
    return {"scratch": {key: value}}


def _merge_outputs(updates: list[dict]) -> dict:
    """Merge routed outputs, combining their scratch sub-dicts."""
    merged: dict = {}
    scratch: dict = {}
    for update in updates:
        scratch.update(update.pop("scratch", {}) or {})
        merged.update(update)
    if scratch:
        merged["scratch"] = scratch
    return merged


# Optional template sections: {?field}...{/field} renders its body only when
# `field` has a real value (non-empty retrieval results for {?context}, web
# results for {?web_context}, a non-blank string / non-empty list otherwise).
_SECTION_RE = re.compile(r"\{\?(\w+)\}(.*?)\{/\1\}", re.DOTALL)


def _render_template(template: str, state: dict) -> str:
    """
    Replace {field_name} placeholders with values from state, scratch or
    computed variables. {?field}...{/field} blocks are optional sections,
    dropped entirely when the field has no real value — e.g.
    "{?context}Context:\n{context}\n\n{/context}Question: {query}" skips the
    whole Context section when retrieval found nothing.
    """
    ranked = state.get("ranked_results") or state.get("retrieval_results", [])
    web_results = state.get("web_search_results", [])
    web_answer = state.get("web_search_answer")
    computed = {
        "context": _build_context(ranked),
        "query": state.get("rewritten_query") or state.get("original_query", ""),
        "chunks_text": _build_chunks_text(state.get("retrieval_results", [])),
        "web_context": _build_web_context(
            web_results,
            web_answer,
            state.get("node_configs", {}).get("WEB_SEARCH", {}).get("citation_instruction"),
        ),
        "current_date": datetime.now(timezone.utc).strftime("%Y-%m-%d"),
    }
    scalars = lambda d: {k: v for k, v in d.items() if isinstance(v, (str, int, float, bool))}  # noqa: E731
    scratch = state.get("scratch", {}) or {}
    all_vars = {**scalars(scratch), **scalars(state), **computed}

    # Presence of a field for {?field} sections: the computed vars render
    # placeholder text even when empty, so test the underlying data instead.
    def has_value(name: str) -> bool:
        if name == "context":
            return bool(ranked)
        if name == "web_context":
            return bool(web_results or web_answer)
        if name == "chunks_text":
            return bool(state.get("retrieval_results"))
        val = scratch.get(name, state.get(name))
        if val is None:
            return name in all_vars and bool(str(all_vars[name]).strip())
        if isinstance(val, str):
            return bool(val.strip())
        if isinstance(val, (list, dict)):
            return bool(val)
        return bool(val)

    template = _SECTION_RE.sub(
        lambda m: m.group(2) if has_value(m.group(1)) else "", template
    )

    def replace(match):
        # {name.field} reads into an object an earlier step wrote (a For each
        # step's {item.vendor}); a list or object an earlier step wrote
        # renders as JSON.
        head, *path = match.group(1).split(".")
        val = all_vars[head] if head in all_vars else scratch.get(head)
        for part in path:
            val = val.get(part) if isinstance(val, dict) else None
        if isinstance(val, (list, dict)):
            return json.dumps(val, ensure_ascii=False)
        return str(val) if val is not None else ""

    return re.sub(r"\{(\w+(?:\.\w+)*)\}", replace, template)


def make_llm_node(agent_type: str, node_id: str | None = None, max_rounds: int | None = None):
    """
    Returns an async LangGraph node function driven entirely by DDB config.

    max_rounds is the graph's cap on this step's tool rounds (its
    maxIterations); a max_rounds key in the node config wins over it.

    Config keys (all optional — sane defaults apply):
      system_prompt                (str)  — SystemMessage content
      input_template               (str)  — HumanMessage with {state_field} placeholders.
                                            Special vars: {query}, {context}, {chunks_text}, {web_context}
      output_key                   (str)  — state field to write the response into
      response_format              (str)  — "text" | "json" | "json_indices"
      json_output_mapping          (dict) — {"llm_key": "state_key"} for response_format=json
      json_indices_source_key      (str)  — state list to reorder for response_format=json_indices
      include_conversation_history (bool) — prepend prior turns before the user message
      model_override               (str)  — override the request-level llm_model
      max_tokens                   (int)  — the most each call of the step may
                                            write, 16 at least and capped to its
                                            model's own limit; unset keeps the
                                            request's
      temperature                  (num)  — 0 to 2; left out for models that
                                            take only their default (reasoning
                                            models, Anthropic while thinking)
      thinking_level               (str)  — "none" | "low" | "medium" | "high":
                                            normalized reasoning depth, mapped to the
                                            serving vendor's native control (OpenAI
                                            reasoning_effort, Anthropic adaptive
                                            thinking + effort, Gemini thinking
                                            budget/level). Unset keeps each vendor's
                                            default behavior, except that a step
                                            that can call ask_user runs at "low"
                                            on models that don't reason by default.

    The step that writes the answer (output_key "generated_response") uses its
    own system_prompt and model when it has them, else the request's resolved
    instruction and llm_model; either way it gets the harness, memories, date
    and citation lines on top.
    """
    async def node(state: RetrievalState) -> dict:
        # Config keyed by node identity first — the same node type can appear
        # multiple times with different configs — then by type (fallback and
        # statically-built graphs).
        configs = state.get("node_configs", {})
        config = (configs.get(node_id) if node_id else None) or configs.get(agent_type, {})

        input_template = config.get("input_template", "{original_query}")
        output_key = config.get("output_key")
        is_response_node = (output_key == "generated_response")

        # A round is one call of a step that runs the in-graph tool loop.
        # Every round tells the model where it stands; the last one binds no
        # tools, so reaching the cap ends in an answer instead of a recursion
        # error. Caller-executed tools are left out: their loop spans requests.
        round_key = node_id or agent_type
        # The built-in tools this step can call: its own `tools` list (any LLM
        # step), else, for the answering step only, the tools the graph's
        # Tools steps enable for this request (never another step's own list).
        enabled_tools = state.get("builtin_tools") or []
        listed_tools = config.get("tools")
        if listed_tools is not None:
            step_tool_names = [t for t in listed_tools if t in enabled_tools]
        elif is_response_node:
            answer_tools = state.get("answer_tools")
            step_tool_names = [t for t in (enabled_tools if answer_tools is None else answer_tools)
                               if t in enabled_tools]
        else:
            step_tool_names = []
        round_no = None
        rounds_cap = None
        if (step_tool_names and config.get("response_format", "text") == "text"
                and not (is_response_node and state.get("response_schema"))):
            rounds_cap = int(config.get("max_rounds") or max_rounds or DEFAULT_MAX_ROUNDS)
            round_no = int((state.get("rounds") or {}).get(round_key, 0)) + 1
        last_round = round_no is not None and round_no >= rounds_cap

        # Per-turn token budget (agent loops): once the run's accumulated usage
        # crosses max_turn_tokens, this call binds NO tools and instructs the
        # model to answer with what it has — a clean exit, not a mid-turn
        # abort.
        max_turn_tokens = int(config.get("max_turn_tokens") or 0) if is_response_node else 0
        spent = (state.get("usage") or {}).get("total_tokens", 0)
        budget_exhausted = bool(max_turn_tokens) and spent >= max_turn_tokens

        # Decided before the prompt is built, so a call that binds no tools
        # carries no instructions about calling them.
        tools_off = budget_exhausted or last_round

        # The step that writes the answer speaks with its own System Prompt (an
        # instruction or inline text) when it has one, else the request's
        # resolved instruction (the chat's persona).
        if is_response_node:
            own_prompt = (config.get("system_prompt") or "").strip()
            system_prompt = own_prompt or state.get("request_system_prompt") or "You are a helpful assistant."
            # Learned user memories (MEMORY node): the core ones ride on the
            # persona; the recalled ones go with the current message (below).
            core_memories, recalled_memories = memory_parts(state)
            if core_memories:
                system_prompt = f"{system_prompt}\n\n{core_memories}"
            # Harness scaffolding (agent-loop discipline: planning, tool use,
            # delegation, stop conditions) PRECEDES the customer persona — the
            # persona says who the agent is, the harness says how it works.
            # Data, not code: resolved from the node config (inline
            # harness_prompt, or a harness_instruction_id resolved upstream in
            # routes/_build_node_configs), so it is editable without a deploy.
            harness_prompt = (config.get("harness_prompt") or "").strip()
            if harness_prompt:
                system_prompt = f"{harness_prompt}\n\n{system_prompt}"
            # Ground the model in the current date so it can judge whether its own
            # knowledge is stale, and — when a web_search tool is bound — nudge it to
            # search rather than answer time-sensitive questions from training data.
            today = datetime.now(timezone.utc).strftime("%Y-%m-%d")
            system_prompt = f"{system_prompt}\n\nThe current date is {today} (UTC)."
            if not tools_off and "spawn_agent" in step_tool_names:
                system_prompt += _subagent_listing(state)
            if not tools_off and "web_search" in step_tool_names:
                system_prompt += (
                    " When answering well depends on current, recent, or post-training "
                    "information (news, prices, releases, events, or anything framed as "
                    "'latest'/'current'/'today'), use the web_search tool and base your "
                    "answer on the results, preferring the most recent sources. If web "
                    "results conflict with your prior knowledge, trust the newer results "
                    "and note when information may be outdated."
                )
            # Tool-call preambles: without this, reasoning models (OpenAI's in
            # particular) deliberate in their hidden reasoning channel and attach
            # tool calls to an EMPTY message, so the thinking panel shows bare
            # call signatures with no stated motive. One narrated sentence per
            # round gives every vendor the "why I'm searching" visibility some
            # models (Grok, often Claude) already provide by habit. The sentence
            # is surfaced as the activity log's `reasoning` for the round and recorded
            # in loop_messages; tool_executor clears generated_response after
            # each round so it can never stand in for the final answer.
            if not tools_off and (step_tool_names or state.get("tools")):
                system_prompt += (
                    "\n\nWhenever you decide to call one or more tools, first write a "
                    "single short sentence telling the user what you are about to do "
                    "and why (for example: \"Let me look up the current property list "
                    "to get an accurate count.\"), then make the call(s) in that same "
                    "turn. One sentence only — it announces the lookup, it is never a "
                    "substitute for the full answer once the results are in."
                )
            if not state.get("response_schema"):
                system_prompt += f"\n\n{_KNOWLEDGE_CITATION_INSTRUCTION}"
        else:
            system_prompt = config.get("system_prompt", "You are a helpful assistant.")
            recalled_memories = ""
        if not tools_off and ASK_USER_TOOL in step_tool_names:
            system_prompt += f"\n\n{ASK_USER_INSTRUCTION}"
        # A step with its own model runs on it (on its own vendor, when it names
        # one); every other step runs on the request's model.
        model_override = config.get("model_override")

        if budget_exhausted:
            logger.warning(
                "Node %s: turn token budget exhausted (%d >= %d) — forcing a final answer",
                agent_type, spent, max_turn_tokens,
            )
            system_prompt += (
                "\n\nYour tool budget for this turn is exhausted. Do not "
                "call any more tools — give your best final answer now "
                "from what you already have, and say plainly what you "
                "could not verify."
            )
        if last_round:
            logger.info("Node %s: round %d of %d — answering without tools", agent_type, round_no, rounds_cap)
        thinking_level = config.get("thinking_level")
        if is_response_node and state.get("request_thinking_level"):
            # The end user's per-request choice (AI-config widget / vendor
            # settings) wins over the agent author's node config — the same
            # precedence the request's model already has on response
            # generators. Pipeline nodes keep their node-level setting.
            thinking_level = state.get("request_thinking_level")
        if thinking_level is not None and thinking_level not in THINKING_LEVELS:
            logger.warning(
                "Node %s: invalid thinking_level %r (expected one of %s) — ignored",
                agent_type, thinking_level, ", ".join(THINKING_LEVELS),
            )
            thinking_level = None
        # Validated 0–2 on write (proxy); None keeps the vendor default.
        temperature = config.get("temperature")
        response_format = config.get("response_format", "text")
        json_output_mapping: dict = config.get("json_output_mapping", {})
        json_indices_source_key: str = config.get("json_indices_source_key", "retrieval_results")
        include_history: bool = config.get("include_conversation_history", True)

        # Short-circuit: skip LLM call if source list for json_indices is empty
        if response_format == "json_indices":
            source = state.get(json_indices_source_key, [])
            if not source:
                logger.info("Node %s: source list is empty — skipping LLM call", agent_type)
                return {**_route_output(output_key, []), "usage": {"input_tokens": 0, "output_tokens": 0, "total_tokens": 0}}

        effective_model = model_override or state.get("llm_model")

        # A step may run on its own vendor ("Vendor › Model"); it then names
        # its model and uses that vendor's key, like a helper on another vendor.
        provider = provider_for_vendor(config.get("vendor") or "") or state["llm_provider"]
        if provider != state["llm_provider"] and not model_override:
            raise StepConfigError("STEP_VENDOR_NO_MODEL", step=node_id or agent_type, vendor=provider_label(provider))
        step_state = state if provider == state["llm_provider"] else {**state, "llm_provider": provider}

        # The key settles the model before the call is shaped: a platform key
        # the pool picked runs its locked model. The durable path resolves
        # inside its step (no secret in a checkpoint) and says which model ran.
        use_durable = _dbos_active()
        call_creds = None
        if not use_durable:
            call_creds = await asyncio.to_thread(credentials_for, step_state)
            effective_model = getattr(call_creds, "model", None) or effective_model
        ran_on: dict = {}
        max_tokens = step_max_tokens(config, state, provider, effective_model)
        if thinking_level is None and ASK_USER_TOOL in step_tool_names and not tools_off:
            thinking_level = thinking_level_for_asking(provider, effective_model)

        # Structured output: a caller-supplied JSON Schema the response must
        # conform to. Only the response generator honors it. Enforced through
        # LangChain's with_structured_output, which maps to each vendor's
        # native mechanism (Anthropic and xAI json_schema, OpenAI and Gemini
        # function calling; see _build_llm_and_structured) — the model cannot
        # emit free-form prose. Mutually exclusive with tools (validated upstream).
        response_schema = state.get("response_schema") if is_response_node and response_format == "text" else None

        # Output contract ("What it gives back"): the step's reply must match
        # the fields' schema, through the vendor's structured output, or the
        # prompt plus validation where the model has none.
        output_fields = config.get("output") or None
        contract_schema = output_contract.compile_schema(output_fields) if output_fields else None
        json_mode = False
        contract_with_tools = False
        if contract_schema is not None:
            json_mode = not supports_structured_output(provider, effective_model)
            # With tools, the rounds run without the schema (a vendor can't
            # bind both); the fields come from one call after the last tool round.
            contract_with_tools = bool(step_tool_names) and not tools_off
            response_schema = None if json_mode or contract_with_tools else contract_schema
            if json_mode:
                system_prompt += "\n\n" + output_contract.json_mode_instruction(contract_schema)

        # Caller-defined tools bind only to the plain-text response generator;
        # JSON-format nodes and pipeline nodes never see them. Native Anthropic
        # tools (computer use etc.) may require beta headers, which must be set
        # when the client is created — so specs are built before get_llm.
        # Built-in tools (graph_tools registry, enabled via the graph's
        # TOOL_EXECUTOR node) bind alongside them — their calls are executed
        # in-graph by the TOOL_EXECUTOR node instead of exiting to the caller.
        tools = (state.get("tools") or []) if is_response_node else []
        builtin_names = step_tool_names
        if tools_off:
            tools, builtin_names = [], []
        if builtin_names:
            # Resolved from the names enabled for THIS request, not from a
            # process-global view of what exists. The customer id lets the
            # customer's own declarative tools resolve alongside the built-ins.
            builtin_specs = await asyncio.to_thread(specs_for, builtin_names, state.get("customer_id"))
            # A caller-defined tool shadowing a built-in name would make its
            # calls ambiguous (executed in-graph vs. by the caller) — built-in wins.
            reserved = {s["name"] for s in builtin_specs}
            shadowed = [t.get("name") for t in tools if t.get("name") in reserved]
            if shadowed:
                logger.warning("Node %s: caller tool(s) %s shadow built-in tools — dropped", agent_type, shadowed)
            tools = [t for t in tools if t.get("name") not in reserved] + builtin_specs
        tools_bound = bool(tools and response_format == "text" and not response_schema)
        tool_specs: list = []
        llm_betas: list = []
        if tools_bound:
            tool_specs, llm_betas = _build_tool_specs(tools, provider)

        tool_choice = _normalize_tool_choice(state.get("tool_choice")) if tools_bound else None

        # Extended thinking (Anthropic adaptive): response generator by
        # default — internal graph nodes (rankers, classifiers) don't need
        # reasoning latency, but an explicit thinking_level opts one in (their
        # history is replayed as condensed text, so the tool-replay constraint
        # below doesn't apply). Must be OFF on client-side tool-result
        # continuations: the replayed assistant tool-call turn is rebuilt from
        # persisted JSON without its thinking blocks, which the API rejects
        # when thinking is on. (In-graph TOOL_EXECUTOR loops keep AIMessages —
        # with thinking blocks — in state, so they're unaffected.)
        # Forced-tool_choice and model-support gates live in
        # _build_llm_and_structured / get_llm.
        if is_response_node:
            allow_thinking = not state.get("query_tool_results")
        else:
            allow_thinking = thinking_level in ("low", "medium", "high")

        # Durable /runs path: the LLM call runs as a memoized DBOS step so a
        # crash/redeploy replays the saved response instead of re-billing the
        # vendor (exactly-once). Build+invoke happen inside the step there, with
        # credentials resolved from DynamoDB so no secret is persisted. The
        # stateless /retrieve path builds the model inline and invokes it directly
        # (request-provided credentials, no DBOS involvement).
        llm = None
        structured_llm = None
        if not use_durable:
            llm, structured_llm = _build_llm_and_structured(
                provider, call_creds, effective_model,
                max_tokens, llm_betas, tools_bound, tool_specs,
                tool_choice, response_schema, allow_thinking=allow_thinking,
                thinking_level=thinking_level, temperature=temperature,
            )

        request_source = state.get("request_source") or "conversation"
        # Cache stable prefixes (system prompt + conversation history) on the response
        # generator. Anthropic requires explicit cache_control blocks; OpenAI caches
        # automatically for prefixes >=1024 tokens.
        cache_anthropic = (provider == "anthropic")

        rendered_input = _render_template(input_template, state)

        # Only the response generator sees images — retrieval/ranking/classification
        # nodes stay text-only (they don't need pixels, and it keeps them cheap).
        query_image_blocks: list = []
        query_file_blocks: list = []
        image_plan = plan_request_images(state, provider, with_history=include_history and is_response_node)
        image_limits = image_plan.limits
        if is_response_node:
            query_image_blocks = await _image_blocks(state.get("query_images", []), strict=True, limits=image_limits)
            # Documents (PDFs) attached this turn, fed per the model's capabilities.
            query_file_blocks = await _file_blocks(
                state.get("query_files", []), provider, effective_model, image_plan,
            )
        def _current_content(record: str, lead: str):
            """The current message: recalled memories, then the record of the
            reply before it, then the person's text and attachments."""
            text = with_reply_record(rendered_input, record) if rendered_input.strip() or record else rendered_input
            text = with_recalled_memories(text, recalled_memories) if text.strip() else text
            text = f"{lead}\n\n{text}" if lead else text
            return _user_content(text, query_image_blocks + query_file_blocks)

        # Tool results for the current turn — must directly follow the assistant
        # message whose tool_calls they answer (the last history turn).
        current_tool_messages = (
            await _tool_messages(state.get("query_tool_results"), provider, image_limits) if is_response_node else []
        )
        # A tool-continuation request may carry no new prompt text; don't send an
        # empty user message in that case.
        has_current_text = bool(rendered_input.strip()) or bool(query_image_blocks) or bool(query_file_blocks)

        async def _conversation(turns: list[dict], lead: str) -> list:
            """The prompt up to the current message: the earlier [turns], with [lead] before the first
            prompt that is sent, for the turns that are left out."""
            messages: list[Any] = [_make_system(system_prompt, cache_anthropic)]

            def _append_current_turn(record: str = "", lead: str = ""):
                messages.extend(current_tool_messages)
                if has_current_text or not current_tool_messages:
                    messages.append(HumanMessage(content=_current_content(record, lead)))

            if not turns:
                _append_current_turn(lead=lead)
                return messages
            if not is_response_node:
                # For extraction/classification, Anthropic expects context in XML tags
                history_text = "\n".join(f"{t.get('role', 'user').capitalize()}: {t.get('content', '')}" for t in turns)
                if lead:
                    history_text = f"{lead}\n{history_text}"
                combined = f"<conversation_context>\n{history_text}\n</conversation_context>\n\n{rendered_input}"
                messages.append(HumanMessage(content=combined))
                return messages
            # For response generation, pass as actual chat turns. The
            # record of what a reply cited, made and ran leads the user
            # turn after it, so its [n] markers keep their meaning; it
            # never ends the reply itself, which a model would copy as
            # its own (UA-664).
            last_idx = len(turns) - 1
            pending_record = ""
            for i, turn in enumerate(turns):
                role = turn.get("role", "user")
                content = turn.get("content", "")
                is_last = (i == last_idx)
                cache_this = cache_anthropic and is_last
                if role == "user":
                    # Replayed tool results precede the turn's own text
                    messages.extend(await _tool_messages(turn.get("tool_results"), provider, image_limits))
                    turn_blocks = await _image_blocks(
                        turn.get("images", []), strict=False, limits=image_limits, omitted=image_plan.omitted,
                    )
                    # Documents attached on a past turn: a note, not a re-send.
                    file_note = _history_file_note(turn.get("files"))
                    if file_note:
                        turn_blocks = turn_blocks + [{"type": "text", "text": file_note}]
                    if content or turn_blocks:
                        content = with_reply_record(content, pending_record)
                        if i == 0 and lead:
                            content = f"{lead}\n\n{content}"
                        pending_record = ""
                        messages.append(_make_human(_user_content(content, turn_blocks), cache_this))
                else:
                    record = render_reply_footer(turn)
                    if record:
                        pending_record = f"{pending_record}\n\n{record}" if pending_record else record
                    turn_tool_calls = turn.get("tool_calls") or []
                    if turn_tool_calls:
                        messages.append(_history_ai_message(content, turn_tool_calls, cache_this))
                    elif content:
                        # A reply stopped before any text has nothing to
                        # replay, and vendors reject an empty assistant turn.
                        messages.append(_make_ai(content, cache_this))
            _append_current_turn(pending_record)
            return messages

        history = (state.get("conversation_history") or []) if include_history else []
        earlier_turns = history[:-1]

        # In-graph agent loop (TOOL_EXECUTOR): replay this request's built-in
        # tool exchanges after the current user turn, so on re-entry the model
        # sees its own tool calls answered and produces the final response.
        # Long loops are compacted first: older rounds fold into an LLM-written
        # summary (see _compact_loop_messages) so the turn never outgrows the
        # context window.
        compaction_scratch: dict = {}
        compaction_usage: dict | None = None
        replay_msgs: list = []
        after_prompt: list = []
        if is_response_node or step_tool_names:
            # This step's own tool exchanges only; untagged ones predate
            # per-step histories and belong to the answering step.
            own_steps = (None, round_key) if is_response_node else (round_key,)
            loop_msgs = [m for m in state.get("loop_messages") or [] if m.get("step") in own_steps]
            if loop_msgs and is_response_node:
                # A compaction_model is one of the step's vendor's models;
                # without one the summary runs on the run's model.
                compaction_state = step_state if config.get("compaction_model") else state
                replay_msgs, compaction_scratch, compaction_usage = (
                    await _compact_loop_messages(compaction_state, config, loop_msgs, use_durable)
                )
            else:
                replay_msgs = loop_msgs
            for lm in replay_msgs:
                if lm.get("role") == "assistant":
                    after_prompt.append(
                        _history_ai_message(lm.get("content", ""), lm.get("tool_calls") or [], False)
                    )
                else:
                    after_prompt.append(
                        ToolMessage(content=lm.get("content", ""), tool_call_id=lm.get("tool_call_id", ""))
                    )

        # Asked for changes at an Approval step (graph.nodes.approval): this
        # step's last response, then the person's note, so the model rewrites
        # its own draft rather than starting over.
        feedback = (state.get("scratch") or {}).get(approvals.feedback_key(round_key))
        if isinstance(feedback, dict) and feedback.get("note"):
            after_prompt.append(AIMessage(content=feedback.get("response") or ""))
            after_prompt.append(HumanMessage(content=approvals.changes_message(feedback["note"])))

        # Where the loop stands goes last, after the replayed tool exchange: the
        # system prompt stays the same in every round, so rounds 2..N read the
        # prompt cache round 1 wrote.
        round_msg = round_message(provider, round_no, rounds_cap) if round_no is not None else None

        async def _prompt(turns: list[dict], lead: str) -> list:
            prompt = [*await _conversation(turns, lead), *after_prompt]
            if cache_anthropic:
                _mark_newest(prompt)
            return prompt if round_msg is None else [*prompt, round_msg]

        # A later round of a conversation that was refused starts with what fit.
        cuts_key = f"history_cuts:{round_key}"
        cuts = int((state.get("scratch") or {}).get(cuts_key) or 0)
        may_be_empty = not current_tool_messages
        sent_turns, lead = context_fit.latest_turns(earlier_turns, cuts, may_be_empty)
        messages = await _prompt(sent_turns, lead)

        logger.info(
            "Node %s: calling LLM, format=%s model=%s caching=%s query_images=%d",
            agent_type, response_format, effective_model, cache_anthropic, len(query_image_blocks),
        )
        if LOG_USER_CONTENT:
            for idx, m in enumerate(messages):
                logger.info("Node %s - Message %d [%s]:\n%s\n---", agent_type, idx, type(m).__name__, _content_summary(m.content))

        # Whether a Parallel step reserved this call's step id: it reserves none for a call after it.
        is_reserved = False

        async def _call(call_messages, schema=response_schema, bind=tools_bound):
            specs, choice = (tool_specs, tool_choice) if bind else ([], None)
            if use_durable:
                args = (provider, state["customer_id"], effective_model,
                        max_tokens, llm_betas, bind, specs,
                        choice, schema, call_messages)
                kwargs = {"allow_thinking": allow_thinking, "thinking_level": thinking_level,
                          "temperature": temperature, "platform_key_id": state.get("platform_key_id")}
                reserved = parallel.take_reserved_step(
                    f"{state['branch_key']}/{round_key}" if state.get("branch_key") else round_key)
                nonlocal is_reserved
                is_reserved = is_reserved or reserved is not None
                out = await (reserved.run_async(_LLM_STEP_OPTIONS, _llm_invoke_step, *args, **kwargs)
                             if reserved else _durable_llm_invoke(*args, **kwargs))
                if out.get("model"):
                    ran_on["model"] = out["model"]
                return out["response"], out["parsed"], out["parsing_error"]
            if schema is response_schema and bind == tools_bound:
                call_llm, call_structured = llm, structured_llm
            else:
                call_llm, call_structured = _build_llm_and_structured(
                    provider, call_creds, effective_model,
                    max_tokens, llm_betas, bind, specs, choice, schema,
                    allow_thinking=allow_thinking, thinking_level=thinking_level, temperature=temperature,
                )
            try:
                result = await _invoke_llm(call_llm, call_structured, call_messages)
            except Exception as e:
                _pooled_call_failed(call_creds, e)
                raise
            _record_pooled_call(call_creds, provider, effective_model, result[0])
            return result

        parsed = None
        parsing_error = None
        llm_start = time.perf_counter()
        try:
            while True:
                try:
                    response, parsed, parsing_error = await _call(messages)
                    break
                except Exception as e:
                    if is_reserved or not context_fit.is_too_long(e):
                        raise
                    shorter = sent_turns
                    while cuts < context_fit.MOST_CUTS and len(shorter) == len(sent_turns):
                        cuts += 1
                        shorter, lead = context_fit.latest_turns(earlier_turns, cuts, may_be_empty)
                    if len(shorter) == len(sent_turns):
                        raise
                    logger.info("Node %s: %s refused the conversation as too long; sent again with the latest %d of %d earlier turns",
                                agent_type, provider, len(shorter), len(earlier_turns))
                    count("llm_context_retry_total", vendor=provider, model=effective_model)
                    sent_turns = shorter
                    messages = await _prompt(sent_turns, lead)
            effective_model = ran_on.get("model") or effective_model
            if response_schema:
                logger.info("Node %s - Received structured response: parsed=%s error=%s", agent_type, parsed is not None, parsing_error)
            elif LOG_USER_CONTENT:
                logger.info("Node %s - Received Response:\n%s\n---", agent_type, response.content)
            else:
                logger.info("Node %s - Received response", agent_type)
        except Exception:
            count("llm_request_total", status="error", vendor=provider, model=effective_model,
                  source=request_source, operation=agent_type.lower())
            raise
        count("llm_request_total", status="ok", vendor=provider, model=effective_model,
              source=request_source, operation=agent_type.lower())
        observe("llm_request_duration_seconds", time.perf_counter() - llm_start, vendor=provider)

        # Every bucket the vendor reported (graph.token_usage); reasoning
        # tokens are part of output_tokens, broken out for spend granularity.
        usage = usage_of(response)
        if is_response_node:
            count_answer_cache(usage, provider, bool(recalled_memories))
        if compaction_usage:
            # The compaction summarization call's spend belongs to this node's
            # turn — fold it in so the run's usage accounting stays complete.
            usage = add_usage(usage, compaction_usage)
        # vendor+model token totals back the cost dashboards until exact
        # costUsd is emitted from the Kotlin proxy (Micrometer pass).
        if usage["input_tokens"]:
            count("llm_tokens_total", usage["input_tokens"], vendor=provider, model=effective_model, direction="input")
        if usage["output_tokens"]:
            count("llm_tokens_total", usage["output_tokens"], vendor=provider, model=effective_model, direction="output")
        if usage["cache_read_tokens"]:
            count("llm_tokens_total", usage["cache_read_tokens"], vendor=provider, model=effective_model, direction="cache_read")
        if usage["cache_creation_tokens"]:
            count("llm_tokens_total", usage["cache_creation_tokens"], vendor=provider, model=effective_model, direction="cache_creation")
        if usage["reasoning_tokens"]:
            count("llm_tokens_total", usage["reasoning_tokens"], vendor=provider, model=effective_model, direction="reasoning")
        if usage["cache_read_tokens"] or usage["cache_creation_tokens"]:
            logger.info(
                "Node %s: cache stats — read=%d creation=%d (provider=%s)",
                agent_type, usage["cache_read_tokens"], usage["cache_creation_tokens"], provider,
            )
        usage = filed_by_model(usage, state, provider, effective_model)

        if contract_schema is not None:
            def _value(reply, reply_parsed):
                return output_contract.parse_json_reply(reply_text(reply.content)) if json_mode else reply_parsed

            final_schema = None if json_mode else contract_schema
            if contract_with_tools:
                raw_calls = (getattr(response, "tool_calls", None) or []) if tools_bound else []
                if raw_calls:
                    result = {"usage": usage, **_trace_entry(agent_type, rendered_input, reply_text(response.content)),
                              "tool_calls": [{"id": c.get("id", ""), "name": c.get("name", ""), "args": c.get("args") or {}}
                                             for c in raw_calls],
                              "tool_step": round_key}
                    if round_no is not None:
                        result["rounds"] = {round_key: round_no}
                        result["trace"][0].update(round=round_no, max_rounds=rounds_cap)
                    if cuts:
                        result["scratch"] = {cuts_key: cuts}
                    return result
                # Done with its tools: one more call, tools off, gives back the fields.
                messages = messages + [
                    AIMessage(content=reply_text(response.content) or "(no notes)"),
                    HumanMessage(content="Give back your result now, in the required format."),
                ]
                response, parsed, parsing_error = await _call(messages, schema=final_schema, bind=False)
                add_call_usage(usage, response)

            value = _value(response, parsed)
            found = output_contract.problems(contract_schema, value)
            if found:
                # One retry, told exactly what was wrong; the failed reply is
                # quoted as text so no unanswered tool call is replayed.
                logger.warning("Node %s: output contract broken (%s) — retrying once", agent_type, found[:3])
                given = json.dumps(value, ensure_ascii=False) if value is not None else reply_text(response.content)
                retry = messages + [HumanMessage(
                    content=f"Your reply was:\n{given[:4000]}\n\n{output_contract.retry_instruction(found)}"
                )]
                response, parsed, parsing_error = await _call(retry, schema=final_schema, bind=False)
                add_call_usage(usage, response)
                value = _value(response, parsed)
                found = output_contract.problems(contract_schema, value)
                if found:
                    path, problem = found[0]
                    raise output_contract.StepOutputError(node_id or agent_type, path, problem)
            labels = output_contract.blind_labels(state.get("scratch") or {})
            value = output_contract.stamp_ids(value, output_fields, _run_id(state), labels)
            result = _merge_outputs([_route_output(f["key"], value.get(f["key"])) for f in output_fields])
            result["usage"] = usage
            result.update(_trace_entry(agent_type, rendered_input, json.dumps(value, ensure_ascii=False)))
            audit = output_contract.audit_of(value, output_fields, labels)
            if audit:
                result["trace"][0]["audit"] = audit
            if round_no is not None:
                result["rounds"] = {round_key: round_no}
                result["trace"][0].update(round=round_no, max_rounds=rounds_cap)
            return result

        if response_format == "json":
            try:
                content = reply_text(response.content).strip()
                if content.startswith("```"):
                    content = re.sub(r"^```[a-z]*\n?", "", content)
                    content = re.sub(r"\n?```$", "", content).strip()
                parsed = json.loads(content)
                result = _merge_outputs([
                    _route_output(state_key, parsed.get(llm_key))
                    for llm_key, state_key in json_output_mapping.items()
                ])
                result["usage"] = usage
                result.update(_trace_entry(agent_type, rendered_input, content))
                return result
            except json.JSONDecodeError:
                logger.error("Node %s: expected JSON, got: %s", agent_type, redact(reply_text(response.content), 200))
                return {"usage": usage, **_trace_entry(agent_type, rendered_input, reply_text(response.content))}

        if response_format == "json_indices":
            source = state.get(json_indices_source_key, [])
            try:
                content = reply_text(response.content).strip()
                if content.startswith("```"):
                    content = re.sub(r"^```[a-z]*\n?", "", content)
                    content = re.sub(r"\n?```$", "", content).strip()
                indices = json.loads(content)
                reordered = [source[i] for i in indices if i < len(source)]
                return {**_route_output(output_key, reordered), "usage": usage,
                        **_trace_entry(agent_type, rendered_input, content)}
            except (json.JSONDecodeError, TypeError, ValueError):
                logger.error("Node %s: expected index array, got: %s — using original order", agent_type, redact(reply_text(response.content), 200))
                return {**_route_output(output_key, source), "usage": usage,
                        **_trace_entry(agent_type, rendered_input, reply_text(response.content))}

        # response_schema set == structured output was requested (structured_llm is
        # built inline on /retrieve, but not on the durable path where the step
        # owns the model — so gate on the schema, which is truthy on both paths).
        if response_schema:
            if parsed is not None:
                return {**_route_output(output_key, json.dumps(parsed)), "usage": usage,
                        **_trace_entry(agent_type, rendered_input, json.dumps(parsed))}
            # Constrained decoding makes this near-unreachable; degrade to the
            # raw text so the caller's own parse (and failover) can decide.
            logger.error(
                "Node %s: structured output parse failed (%s) — returning raw text",
                agent_type, parsing_error,
            )
            return {**_route_output(output_key, reply_text(response.content)), "usage": usage,
                    **_trace_entry(agent_type, rendered_input, reply_text(response.content))}

        # response_format == "text"
        result = {**_route_output(output_key, reply_text(response.content)), "usage": usage,
                  **_trace_entry(agent_type, rendered_input, reply_text(response.content))}
        if round_no is not None:
            result["rounds"] = {round_key: round_no}
            result["trace"][0].update(round=round_no, max_rounds=rounds_cap)
        if compaction_scratch:
            # Pin the fold (summary + high-water mark) so later iterations
            # reuse it instead of re-summarizing every round.
            result["scratch"] = {**result.get("scratch", {}), **compaction_scratch}
        if cuts:
            result["scratch"] = {**result.get("scratch", {}), cuts_key: cuts}
        if tools_bound:
            raw_tool_calls = getattr(response, "tool_calls", None) or []
            if raw_tool_calls:
                result["tool_calls"] = [
                    {"id": c.get("id", ""), "name": c.get("name", ""), "args": c.get("args") or {}}
                    for c in raw_tool_calls
                ]
                result["tool_step"] = round_key
                logger.info(
                    "Node %s: model requested %d tool call(s): %s",
                    agent_type, len(raw_tool_calls), [c.get("name") for c in raw_tool_calls],
                )
        return result

    node.__name__ = f"llm_node_{agent_type.lower()}"
    return node
