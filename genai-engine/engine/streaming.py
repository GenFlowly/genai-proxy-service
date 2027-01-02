import ast
import json
import logging
import re
import time
import traceback
from typing import Any, AsyncIterator, Awaitable, Callable, Optional

from dbos._error import DBOSMaxStepRetriesExceeded

from activity import ActivityRecorder
from activity.recorder import routes_of, stop_reason_of as _stop_reason_of
from activity.schema import TURN_COMPLETED, TURN_ERROR
from content_logging import LOG_USER_CONTENT
from encoding_library.observability import count, redact
from encoding_library.utils.paygo import PaygoRefusal
from graph import messages
from graph.context_fit import TOO_LONG_MARKERS
from graph.image_normalize import ImageNormalizationError
from graph import approvals, for_each, parallel
from graph.other_keys import OtherKeyUsage
from graph.output_contract import StepOutputError
from graph.persisted_errors import PersistedError
from graph.knowledge_references import ReferenceTail
from graph.reply_text import StreamedReplies
from graph.state import RetrievalState, merge_by_model
from graph.token_usage import add_usage, empty_usage, usage_of

logger = logging.getLogger(__name__)

# Same marker shape the client's linkifyCitations matches (Response.tsx).
_CITATION_MARKER = re.compile(r"\[(\d{1,3})\]")

# How often (at most) stream_events_dicts polls should_stop between events.
_STOP_CHECK_INTERVAL_SECONDS = 1.0


def _cited_web_sources(sources: list, answer: str) -> Optional[list]:
    """The subset of `sources` the final answer actually cites — or None when
    no trimming event should be emitted.

    Models search broadly but cite narrowly, so the mid-turn web_sources
    snapshots (every result of every search) are mostly noise by the time the
    answer exists. Consumers treat web_sources as last-write-wins (the client
    replaces its list, the proxy persists the last event), so one trimmed
    event at end of turn is all it takes to show/persist only cited entries —
    while the activity log keeps every per-call result for the panel.

    Original `index` values are preserved: the client resolves [n] markers via
    each entry's index field, never array position, so gaps are fine and the
    already-streamed answer text needs no rewriting.

    None (emit nothing, the full list stands) when: there are no sources; the
    answer carries no [n] markers at all — a model that searched but cited
    nothing keeps full provenance; the markers match no entry (stray
    numbering — a full list beats an empty one); or nothing would be trimmed.
    """
    if not sources or not answer:
        return None
    cited = {int(n) for n in _CITATION_MARKER.findall(answer)}
    if not cited:
        return None
    trimmed = [s for s in sources if s.get("index") in cited]
    if not trimmed or len(trimmed) == len(sources):
        return None
    return trimmed

# (substring set, error_type, user-facing label) — checked in order, first
# match wins. Substrings are matched against the lowercased exception
# type+message, which is vendor-agnostic: litellm, langchain and the native
# SDKs all put these markers somewhere in the exception.
_LLM_ERROR_KINDS = [
    # The Mac's gateway answers 502 with these codes when the vendor can't be reached.
    (("vendor_unreachable", "vendor_tls"), "vendor_unreachable", "VENDOR_UNREACHABLE"),
    # Before the ones matched by a status code: the token counts in the text can contain it.
    (TOO_LONG_MARKERS, "context_length", "TURN_CONTEXT_TOO_LONG"),
    (("ratelimit", "rate limit", "resource_exhausted", "too many requests", "429",
      "quota", "insufficient balance", "exceeded_current_quota"),
     "rate_limit", "TURN_RATE_LIMIT"),
    (("authentication", "unauthorized", "invalid api key", "api key not valid",
      "invalid_api_key", "401", "permission denied", "403"),
     "auth", "TURN_KEY_REJECTED"),
    (("not found", "does not exist", "model_not_found", "404", "decommissioned"),
     "model_not_found", "TURN_MODEL_NOT_FOUND"),
]


def _extract_provider_detail(raw: str) -> str:
    """Pull the human sentence out of a nested provider error blob."""
    import re

    # Providers nest JSON-in-string; unescape the common wrappers first
    flat = raw.replace("\\n", " ").replace('\\"', '"')
    detail = None
    for pattern in (r'"message"\s*:\s*"([^"{}]{10,400})"', r"'message'\s*:\s*'([^'{}]{10,400})'"):
        m = re.search(pattern, flat)
        if m:
            detail = m.group(1)
            break
    if detail is None:
        # No parsable message field — take the prose before any JSON payload
        detail = flat.split("{", 1)[0]
    # Drop "libname.SomeError: SomeError: VendorException - " chains and
    # leftover escape debris
    detail = re.sub(r"^(?:[\w.]*(?:Error|Exception)\b[\s:—-]*)+", "", detail)
    # OpenAI rate-limit boilerplate: account IDs and a docs link the user can't act on
    detail = re.sub(r"\s+(?:in\s+)?(?:project\s+proj_|organization\s+org-)\S+", "", detail)
    detail = re.sub(r"\s*Visit https?://\S+(?: to learn more)?\.?", "", detail)
    detail = detail.replace("\\", " ")
    # A vendor refusing a key tends to quote it (UA-504).
    return redact(" ".join(detail.split()), strict=True, max_length=300) or ""


def log_stream_failure(e: BaseException, kind: str, what: str = "Stream") -> None:
    """The failure in the log. A vendor's text quotes what it was sent (the prompt, a key it
    refused), so outside development (content_logging) the line keeps the error's class, its kind
    and the frames, never its text."""
    if LOG_USER_CONTENT:
        logger.error("%s: unhandled exception — %s", what, e, exc_info=True)
        return
    logger.error("%s: unhandled exception — %s (%s)\n%s", what, type(e).__name__, kind,
                 "".join(traceback.format_tb(e.__traceback__)).rstrip())


def user_facing_llm_error(e: Exception, provider: str) -> tuple[str, dict]:
    """Classify an LLM-call failure into (error_type, the error event's
    message fields — see graph.messages.payload).

    Vendor-agnostic by design: works off exception type/message markers, not
    per-vendor exception classes, so new BYOK providers are covered for free.
    """
    if isinstance(e, DBOSMaxStepRetriesExceeded) and e.errors:
        # The durable LLM step gave up after retrying a transient vendor error;
        # DBOS's own message ("Step llm_invoke has exceeded…") hides it.
        e = e.errors[-1]
    if isinstance(e, StepOutputError):
        # A step's reply broke its output contract twice; the message names
        # the field, and the validator's own words follow as the detail.
        return "invalid_output", messages.payload(e.code, {"path": e.path}, e.problem)
    if isinstance(e, ImageNormalizationError):
        # Our own attachment check, not a vendor failure: the message is already
        # a user-facing sentence (unsupported format, too large, unreadable).
        return "attachment_error", messages.payload(e.code, e.params)
    if isinstance(e, PaygoRefusal):
        # A PAYGO call refused before any vendor call (a FREE cap, no platform
        # key): the proxy's own message code.
        refusal = {"error": str(e), "code": e.code}
        if e.params:
            refusal["params"] = dict(e.params)
        return "paygo", refusal
    if isinstance(e, messages.CodedMessage):
        # The agent can't go on as configured (a For each step over too many
        # items, a step on a vendor without a model): our own sentence.
        return "agent_error", messages.payload(e.code, e.params)
    raw = f"{type(e).__name__}: {e}"
    low = raw.lower()
    kind, code = "provider_error", "TURN_PROVIDER_ERROR"
    for needles, k, c in _LLM_ERROR_KINDS:
        if any(n in low for n in needles):
            kind, code = k, c
            break
    if code == "VENDOR_UNREACHABLE":
        return kind, messages.payload(code, {"provider": provider})
    detail = _extract_provider_detail(str(e))
    return kind, messages.payload(code, {"provider": provider}, detail or None)


def _http_status(e: BaseException) -> int | None:
    """The status a vendor's SDK keeps on its error (or the one it wraps), else the one it writes into the text."""
    for error in (e, e.__cause__):
        for name in ("status_code", "code"):
            if isinstance(status := getattr(error, name, None), int):
                return int(status)
    written = re.search(r"\bError code: (\d{3})\b", str(e))
    return int(written.group(1)) if written else None


KEY_REJECTED, KEY_RATE_LIMITED = "rejected", "rate_limited"
_KEY_CODES = {
    **dict.fromkeys(("invalid_api_key", "api_key_invalid", "authentication_error", "unauthenticated"), KEY_REJECTED),
    **dict.fromkeys(("rate_limit_exceeded", "rate_limit_error", "insufficient_quota", "resource_exhausted"), KEY_RATE_LIMITED),
}
_KEY_SENTENCES = (
    (KEY_RATE_LIMITED, re.compile(r"(?:429 )?(?:rate limit (?:reached|exceeded)|too many requests|you exceeded your current quota|resource_exhausted)\b", re.IGNORECASE)),
    (KEY_REJECTED, re.compile(r"(?:400 )?(?:(?:incorrect|invalid) (?:x-)?api[- ]key\b(?! for)|api key not valid\b)", re.IGNORECASE)),
)


def _vendor_answer(e: BaseException) -> dict:
    """The error object of a vendor's answer, from where its SDK keeps it, else from where the SDK writes it into the text."""
    for name in ("body", "details"):
        if isinstance(body := getattr(e, name, None), dict):
            break
    else:
        try:
            body = ast.literal_eval(text[at:]) if (at := (text := str(e)).find("{")) >= 0 else {}
        except (ValueError, SyntaxError, MemoryError, RecursionError):
            body = {}
    inner = body.get("error") if isinstance(body, dict) else None
    return inner if isinstance(inner, dict) else body if isinstance(body, dict) else {}


def _key_word(e: BaseException) -> str | None:
    """What a vendor's answer says about the key: by its error code, else by one of the vendors' own sentences at the start
    of its message. Anywhere else the message can quote the request, a tool's name for one."""
    answer = _vendor_answer(e)
    reasons = [d.get("reason") for d in answer.get("details") or () if isinstance(d, dict)] if isinstance(answer.get("details"), list) else []
    for code in (answer.get("code"), answer.get("type"), answer.get("status"), *reasons):
        if isinstance(code, str) and (word := _KEY_CODES.get(code.lower())):
            return word
    message = answer.get("message")
    text = message if isinstance(message, str) else e.message if isinstance(e, PersistedError) else str(e)
    return next((word for word, sentence in _KEY_SENTENCES if sentence.match(text)), None)


def key_failure(e: BaseException) -> str | None:
    """What a failed run says about the key of the call that failed: KEY_REJECTED (the vendor doesn't take it),
    KEY_RATE_LIMITED, or None. Only the vendor's status or its word about the key (_key_word) say it: a 403 is about what
    was asked for, and a database or a tool can refuse a sign-in too. The call needn't have run on the run's own key: a
    step can be another vendor's."""
    if isinstance(e, DBOSMaxStepRetriesExceeded) and e.errors:
        e = e.errors[-1]
    if isinstance(e, (messages.CodedMessage, PaygoRefusal, ImageNormalizationError)):
        return None
    status = _http_status(e)
    if status in (402, 429):
        return KEY_RATE_LIMITED
    if status == 401:
        return KEY_REJECTED
    if status not in (None, 400):
        return None
    return next((word for error in (e, e.__cause__) if error is not None and (word := _key_word(error))), None)


def model_is_gone(e: BaseException, model: str | None) -> bool:
    """Whether the vendor refused the run because it has no `model` for this account. The answer has to say
    so of the model itself: a file, a collection or an agent can be missing in a run on it too. A
    retired model is a 400 at some vendors."""
    if isinstance(e, DBOSMaxStepRetriesExceeded) and e.errors:
        e = e.errors[-1]
    if not model or _http_status(e) not in (None, 400, 404, 410):
        return False
    named = rf"(?<![\w.-]){re.escape(model)}(?![\w-]|\.\w)"
    gone = (r"(?:does not exist|doesn't exist|(?:is |was )?not found|(?:is|was|has been) (?:decommissioned|retired|shut down)"
            r"|has been deprecated|is no longer (?:available|supported))")
    return re.search(rf"\bmodels?[\s:/'\"`]+{named}['\"`]*\s+{gone}|not_found_error.{{0,80}}\bmodel:\s*{named}",
                     str(e), re.IGNORECASE | re.DOTALL) is not None


async def stream_events_dicts(
    state: RetrievalState,
    graph: Any = None,
    node_type_map: Optional[dict[str, str]] = None,
    node_name_map: Optional[dict[str, str]] = None,
    streaming_nodes: Optional[set[str]] = None,
    recursion_limit: int = 25,
    request_start: Optional[float] = None,
    structured_output: bool = False,
    builtin_tool_names: Optional[set[str]] = None,
    thread_id: Optional[str] = None,
    should_stop: Optional[Callable[[], Awaitable[bool]]] = None,
    recorder: Optional[ActivityRecorder] = None,
) -> AsyncIterator[dict]:
    """
    Run a graph and yield outbound stream events as plain dict payloads:
    {'activity': …}, {'content': …}, {'content_reset': True},
    {'tool_calls': …}, {'web_sources': …}, {'generated_artifacts': …},
    {'stop_reason': …}, {'usage': …}, or {'error': …, 'error_type': …}.

    activity events are the turn's step log for the client's thinking panel
    (see the activity package); every graph event passes through the turn's
    ActivityRecorder first.

    stop_reason is the vendor's raw finish reason (end_turn / stop / max_tokens /
    refusal / content_filter / …) for the round that ends the turn — streamed
    verbatim so the client can always show why generation stopped, and so a
    refusal (empty content, no exception) isn't a silent blank.

    content_reset fires when a generation round ends in tool calls that will be
    executed in-graph: the round's streamed content was a tool-call preamble,
    and consumers accumulating content into answer text must discard it before
    the next round streams.

    Transport-agnostic — this is the single source of truth for the event
    protocol. `stream_response` wraps each dict as an SSE `data:` frame for the
    stateless /retrieve path; the durable agent_run workflow publishes each dict
    to run_events for the /runs path. The `[DONE]` sentinel is a transport
    concern and is NOT emitted here — the SSE wrapper / the run's terminal row
    signal end-of-stream.

    Args:
        state:           Initial RetrievalState.
        graph:           Compiled LangGraph to run.
        node_type_map:   Maps nodeId -> nodeType.
        streaming_nodes: Set of nodeIds whose LLM token output should be streamed
                         as content chunks. Agents with is_streaming=true in DDB config.
        request_start:   time.monotonic() taken when the HTTP request was received;
                         the activity log's clock starts there.
        structured_output: True when the request carries a response_schema. Token
                         deltas are then partial JSON (only valid once complete),
                         so per-token streaming is suppressed and the finished
                         JSON object is emitted as a single content chunk when
                         the generator node completes. Any synthetic schema tool
                         call is never surfaced as a tool_calls event.
        builtin_tool_names: Names of built-in (graph_tools) tools bound for this
                         request. Their calls are executed in-graph by the
                         TOOL_EXECUTOR node and must never be emitted to the
                         caller as tool_calls events.
        thread_id:       When set, passed as config.configurable.thread_id so a
                         checkpointer-bound (durable) graph persists/resumes this
                         run. The stateless /retrieve path leaves it None.
        should_stop:     Async predicate polled between graph events (throttled);
                         True aborts the run — remaining steps (LLM rounds, web
                         searches, vector lookups) are skipped. The /retrieve
                         path passes request.is_disconnected so a user cancel
                         (the proxy drops the connection) stops billing; the
                         durable /runs path leaves it None — background runs
                         outlive their stream by design and are stopped via
                         their own cancel endpoint.
        recorder:        The turn's ActivityRecorder when the caller runs several
                         graph passes as one turn (durable human-input resumes):
                         the caller then calls finish(). When None, this call
                         owns a fresh recorder and ends the turn itself.
    """
    if graph is None:
        raise ValueError("stream_events_dicts requires a compiled graph — no fallback available")

    node_type_map = node_type_map or {}
    node_name_map = node_name_map or {}
    streaming_nodes = streaming_nodes or set()
    builtin_tool_names = builtin_tool_names or set()
    owns_recorder = recorder is None
    if owns_recorder:
        configs = (state.get("node_configs") or {}) if isinstance(state, dict) else {}
        hidden_types, hidden_names = for_each.hidden_steps(configs, node_type_map)
        recorder = ActivityRecorder(
            node_type_map={**node_type_map, **hidden_types},
            node_name_map={**node_name_map, **hidden_names},
            streaming_nodes=streaming_nodes,
            structured_output=structured_output,
            started_at=request_start,
            branches=parallel.branch_map(configs, node_type_map),
            routes=routes_of(configs),
            node_configs=configs,
        )

    # `state` is the initial RetrievalState dict on a fresh run, but on a durable
    # resume it's a langgraph Command(resume=...) — guard the dict-only accesses.
    _provider = state.get("llm_provider", "") if isinstance(state, dict) else ""
    if isinstance(state, dict):
        logger.info(
            "Stream: starting astream_events for customer=%s provider=%s streaming_nodes=%s",
            state.get("customer_id"), _provider, streaming_nodes,
        )
    else:
        logger.info("Stream: resuming astream_events (Command) streaming_nodes=%s", streaming_nodes)
    token_count = 0
    event_count = 0
    # Final-answer accumulator + last emitted web_sources snapshot, for the
    # end-of-turn cited-only trimming event (see _cited_web_sources).
    answer_parts: list[str] = []
    # The answer a step wrote without streaming tokens (a pipeline's report):
    # the run's answer when no tokens streamed.
    last_written_answer = ""
    last_web_sources: list = []
    reference_tail = ReferenceTail()
    # A phased reply streams only its final answer (graph.reply_text).
    replies = StreamedReplies()
    by_model: dict = {}
    # Every bucket the vendors reported (graph.token_usage); reasoning tokens
    # are part of output_tokens, broken out for spend granularity.
    usage = empty_usage()
    # The calls that ran on platform keys this process's pool picked, which
    # the run reports apart (graph.other_keys).
    on_other_keys = OtherKeyUsage()
    config: dict = {"recursion_limit": recursion_limit, "callbacks": [on_other_keys]}
    if thread_id is not None:
        # Required by LangGraph whenever a checkpointer is attached (durable runs).
        config["configurable"] = {"thread_id": thread_id}
    try:
        events = graph.astream_events(state, config=config, version="v2")
        last_stop_check = time.monotonic()
        async for event in events:
            # A gone client (user hit Stop → the proxy cancelled its relay and
            # dropped this connection) makes every further step unobservable
            # billed work. aclose() cancels the graph's in-flight tasks, so no
            # future step runs; the step currently executing still completes.
            if should_stop is not None and time.monotonic() - last_stop_check >= _STOP_CHECK_INTERVAL_SECONDS:
                last_stop_check = time.monotonic()
                if await should_stop():
                    count("stream_client_disconnect_total", vendor=_provider)
                    logger.info(
                        "Stream: client disconnected — aborting run after %d events, %d tokens",
                        event_count, token_count,
                    )
                    await events.aclose()
                    return
            event_type = event.get("event", "")
            node = event.get("metadata", {}).get("langgraph_node", "")
            event_count += 1

            logger.debug(
                "Stream event #%d: type=%s node=%s name=%s",
                event_count, event_type, node, event.get("name", ""),
            )
            for activity_event in recorder.observe(event):
                yield {"activity": activity_event}

            node_type = node_type_map.get(node, node)
            is_node_event = bool(node) and event.get("name") == node

            if event_type == "on_chain_start" and is_node_event:
                logger.info("Stream: node START → %s (type=%s)", node, node_type)

            elif event_type == "on_chain_end" and is_node_event:
                logger.info("Stream: node END   → %s (type=%s)", node, node_type)
                output = event.get("data", {}).get("output", {})
                # The part of a step's tokens spent on another model than the turn's
                # (a helper, a For each vendor, the step's own model). Only the
                # agent's own steps count: a helper's run and a nested step's tokens
                # are already in the step that ran them.
                namespace = event.get("metadata", {}).get("langgraph_checkpoint_ns") or ""
                if isinstance(output, dict) and node in node_type_map and "|" not in namespace:
                    by_model = merge_by_model(by_model, (output.get("usage") or {}).get("by_model"))
                if isinstance(output, dict) and "|" not in (event.get("metadata", {}).get("langgraph_checkpoint_ns") or ""):
                    written = output.get("generated_response")
                    if isinstance(written, str) and written.strip() and not output.get("tool_calls"):
                        last_written_answer = written
                if node_type == "APPROVAL" and isinstance(output, dict) and (
                        ((output.get("scratch") or {}).get("approval") or {}).get("decision") == approvals.CHANGES):
                    # The person asked for changes: the draft streamed so far is
                    # replaced by the Send back step's next one, so consumers drop
                    # it (the activity log keeps it, in that step's response).
                    answer_parts.clear()
                    reference_tail.reset()
                    last_written_answer = ""
                    yield {"content_reset": True}
                if isinstance(output, dict):
                    # Web sources go to the caller so [n] citation markers in the
                    # generated text can be rendered as links. Emitted as soon as
                    # the search node completes — before generation streams.
                    # Artifacts produced by built-in tools (e.g. generated
                    # PDFs) go to the caller for persistence + download links.
                    # A flow step (For each, Loop, Parallel) brings back the
                    # sources its inner Tools steps found, renumbered after the
                    # run's, so it sends them like a Tools step.
                    if node_type and node_type.upper() in ("TOOL_EXECUTOR", "FOR_EACH", "LOOP", "PARALLEL"):
                        artifacts = output.get("generated_artifacts", [])
                        if artifacts:
                            yield {"generated_artifacts": artifacts}
                        # Citable sources any built-in tool surfaced (web_search
                        # today). Already {index, title, url} with turn-global
                        # indices — the full accumulated snapshot, so the answer's
                        # [n] markers resolve to links.
                        tool_sources = output.get("tool_sources") or []
                        if tool_sources:
                            last_web_sources = tool_sources
                            yield {"web_sources": tool_sources}
                    # Structured output: the guaranteed-JSON response arrives as
                    # one content chunk when the generator node completes.
                    if structured_output and node in streaming_nodes:
                        content = output.get("generated_response")
                        if content:
                            token_count += 1
                            answer_parts.append(content)
                            yield {"content": content}

            if event_type == "on_chat_model_start":
                logger.info("Stream: LLM call started in node=%s", node)
            elif event_type == "on_chat_model_end":
                output = event["data"].get("output")
                meta = getattr(output, "usage_metadata", None) or {}
                usage = add_usage(usage, usage_of(output))
                logger.info(
                    "Stream: LLM call ended node=%s — chunk_usage=%s running_total=%s",
                    node, meta, usage,
                )
                # Tool calls from the response generator go to the caller, who
                # executes them and continues the turn via tool_results. Under
                # structured output the only tool call is the schema's synthetic
                # forced tool — never surface it.
                if node in streaming_nodes and not structured_output:
                    raw_tool_calls = getattr(output, "tool_calls", None) or []
                    # Built-in tool calls are executed in-graph by the
                    # TOOL_EXECUTOR node — never surfaced to the caller. On a
                    # mixed turn the executor drops the caller-defined calls
                    # too (see tool_executor.py), so emit nothing.
                    has_builtin = any(c.get("name", "") in builtin_tool_names for c in raw_tool_calls)
                    # A phased reply with no final answer held its text back:
                    # it is the reply's text, unless content_reset follows.
                    held = replies.end(event.get("run_id"))
                    if held and not has_builtin:
                        token_count += 1
                        held = reference_tail.feed(held)
                        if held:
                            answer_parts.append(held)
                            yield {"content": held}
                    if raw_tool_calls and not has_builtin:
                        tool_calls = [
                            {"id": c.get("id", ""), "name": c.get("name", ""), "args": c.get("args") or {}}
                            for c in raw_tool_calls
                        ]
                        logger.info("Stream: emitting %d tool call(s): %s", len(tool_calls), [c["name"] for c in tool_calls])
                        yield {"tool_calls": tool_calls}
                    elif has_builtin:
                        logger.info(
                            "Stream: suppressing tool_calls event — built-in call(s) handled in-graph: %s",
                            [c.get("name") for c in raw_tool_calls],
                        )
                        # Any text this round streamed was a tool-call preamble
                        # ("Let me look up…"), not answer text — the graph loops
                        # through TOOL_EXECUTOR and a fresh generation round
                        # follows. Tell consumers to discard what they have
                        # accumulated so far: the proxy resets its persistence
                        # buffer and the client clears the visible text. The
                        # preamble itself is preserved in the activity log's
                        # llm step as `reasoning`, so nothing is lost from the panel.
                        answer_parts.clear()
                        reference_tail.reset()
                        yield {"content_reset": True}
                    if not raw_tool_calls:
                        # This round produced no tool calls, so it terminates the
                        # turn — a plain answer (end_turn/stop), a length cap
                        # (max_tokens), or a refusal/safety block (empty content).
                        # Stream the raw reason so the client can always show why
                        # generation ended, and so a refusal isn't a silent blank.
                        # In-graph tool rounds are skipped: the reason there is
                        # "tool_use", and the *next* round carries the real
                        # terminal reason.
                        stop_reason = _stop_reason_of(output)
                        if stop_reason:
                            logger.info("Stream: node=%s stop_reason=%s", node, stop_reason)
                            yield {"stop_reason": stop_reason}

            if event_type == "on_chat_model_stream" and node in streaming_nodes and not structured_output:
                # With tools bound, providers stream tool-call argument deltas as
                # block lists — only the text reaches the content stream.
                text = replies.feed(event.get("run_id"), event["data"].get("chunk"))
                if text:
                    token_count += 1
                    text = reference_tail.feed(text)
                    if text:
                        answer_parts.append(text)
                        yield {"content": text}

        logger.info(
            "Stream: completed — %d events processed, %d tokens emitted",
            event_count, token_count,
        )
        if token_count == 0:
            # Alarmed on: the user received an empty answer inside a 200 response.
            count("stream_zero_tokens_total", vendor=_provider)
            logger.warning("Stream: ZERO tokens emitted — streaming node may have failed or produced no output")
        logger.info(
            "Stream: total usage — input_tokens=%d output_tokens=%d total_tokens=%d cache_read=%d cache_creation=%d reasoning=%d",
            usage["input_tokens"], usage["output_tokens"], usage["total_tokens"],
            usage["cache_read_tokens"], usage["cache_creation_tokens"], usage["reasoning_tokens"],
        )
        # Turn complete — replace the full web_sources snapshot with the cited
        # subset (last-write-wins downstream: live panel trims, proxy persists
        # only these). Skipped on the error path above: a partial answer keeps
        # the full list.
        rest, knowledge_sources = reference_tail.finish(s.get("index") for s in last_web_sources)
        if rest:
            answer_parts.append(rest)
            yield {"content": rest}
        answer = "".join(answer_parts) or last_written_answer
        if last_web_sources:
            found = {s.get("index") for s in last_web_sources}
            recorder.cite(int(n) for n in _CITATION_MARKER.findall(answer) if int(n) in found)
        trimmed_sources = _cited_web_sources(last_web_sources, answer)
        if trimmed_sources is not None:
            logger.info(
                "Stream: trimming web_sources to cited entries — %d → %d",
                len(last_web_sources), len(trimmed_sources),
            )
        if knowledge_sources:
            # Citations from the model's own knowledge join the list after the
            # tools' sources, so every [n] in the answer resolves the same way.
            logger.info("Stream: %d citation(s) from the model's own knowledge", len(knowledge_sources))
            trimmed_sources = sorted(
                (trimmed_sources if trimmed_sources is not None else last_web_sources) + knowledge_sources,
                key=lambda source: source.get("index", 0),
            )
        if trimmed_sources is not None:
            yield {"web_sources": trimmed_sources}
        if owns_recorder:
            for activity_event in recorder.finish(TURN_COMPLETED):
                yield {"activity": activity_event}
        if by_model:
            usage["by_model"] = by_model
        yield {"usage": on_other_keys.add_to(usage)}
    except Exception as e:
        # The HTTP status is already 200 by now — this counter is the only
        # failure signal for errors surfaced mid-stream.
        count("stream_error_total", vendor=_provider)
        kind, error = user_facing_llm_error(e, _provider)
        log_stream_failure(e, kind)
        rest, _ = reference_tail.finish()
        if rest:
            yield {"content": rest}
        for activity_event in recorder.fail(error):
            yield {"activity": activity_event}
        if owns_recorder:
            for activity_event in recorder.finish(TURN_ERROR):
                yield {"activity": activity_event}
        yield {**error, "error_type": kind}


async def stream_response(
    state: RetrievalState,
    graph: Any = None,
    node_type_map: Optional[dict[str, str]] = None,
    node_name_map: Optional[dict[str, str]] = None,
    streaming_nodes: Optional[set[str]] = None,
    recursion_limit: int = 25,
    request_start: Optional[float] = None,
    structured_output: bool = False,
    builtin_tool_names: Optional[set[str]] = None,
    thread_id: Optional[str] = None,
    should_stop: Optional[Callable[[], Awaitable[bool]]] = None,
) -> AsyncIterator[str]:
    """SSE wrapper over stream_events_dicts for the stateless /retrieve path:
    each event dict becomes a `data: {json}\\n\\n` frame, followed by the
    terminating `data: [DONE]\\n\\n`."""
    try:
        async for payload in stream_events_dicts(
            state,
            graph=graph,
            node_type_map=node_type_map,
            node_name_map=node_name_map,
            streaming_nodes=streaming_nodes,
            recursion_limit=recursion_limit,
            request_start=request_start,
            structured_output=structured_output,
            builtin_tool_names=builtin_tool_names,
            thread_id=thread_id,
            should_stop=should_stop,
        ):
            yield f"data: {json.dumps(payload)}\n\n"
    except GeneratorExit:
        # Client disconnected (Starlette aclose()): yielding here would raise
        # "async generator ignored GeneratorExit" and leave inner-generator
        # cleanup to GC. GeneratorExit is a BaseException, so it must be
        # caught before the broader handler below.
        raise
    except BaseException:
        yield "data: [DONE]\n\n"
        raise
    else:
        yield "data: [DONE]\n\n"
