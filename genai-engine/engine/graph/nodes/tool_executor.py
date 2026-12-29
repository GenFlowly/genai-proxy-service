"""TOOL_EXECUTOR node: executes backend tool calls inside the graph.

The response generator binds the tools enabled for this request (see llm_node)
and may answer with tool_calls. A "tool_route" conditional edge sends in-graph
calls here; this node executes them (concurrently — a turn's calls are
independent by construction, the model issued them together before seeing any
result), records the exchange in loop_messages
(replayed by the generator on the next iteration), and loops back to the
generator. Caller-defined tool calls are never executed here — they exit the
graph to the API caller as before. Shareable lookups (web_search) go through
graph.lookup_pool, so the parallel per-model runs of one user message fetch a
result once and the siblings reuse it.

What may execute is decided by state["builtin_tools"] — the set enabled for
THIS customer's request — not by whatever happens to be registered in the
process. Credentials for those tools are resolved once here, off the event
loop, and handed to the tools through ToolContext.secrets; they are never read
from process environment variables and never written into graph state, which
the durable runtime checkpoints to Postgres.

Mixed turns (built-in + caller-defined calls together) execute the built-in
subset and DROP the caller-defined calls from the recorded assistant turn, so
no dangling tool-call ids reach the vendors; the model re-issues caller tools
on the next iteration if it still needs them.

Durable runs (/runs): after a crash DBOS re-invokes the run and LangGraph runs
the graph again from START; only DBOS steps replay their recorded results. So
every call that reaches a tool runs as a DBOS step ("tool_call:<name>") at a
step id reserved in the model's call order before the calls start side by
side: a recovered run replays a finished call (web search credits, a PDF
written, a scratch file, a connector call) instead of making it again. A call
cut off mid-way by the crash has no record and runs again; DBOS steps are
at-least-once. spawn_agent is not a step: its children are child workflows
(_ChildWorkflowOrder). Inside a For each branch the calls still run plain:
branches reach their tool rounds in whatever order their models answer, so
ids drawn there would not replay in order (graph/for_each.py reserves ids
for LLM calls only).
"""
import asyncio
import hashlib
import logging
import re
import time
import uuid
from contextlib import asynccontextmanager
from dataclasses import replace
from functools import partial

from langgraph.types import interrupt

from activity.facts import report_call
from encoding_library.observability import count, observe, redact
from graph import approvals
from graph.agent_names import agent_name_of
from graph.ask_user_tool import ASK_USER_TOOL, UNAVAILABLE_TEXT, reply_text
from graph.fs_tools import SCRATCH_TAGS
from graph.lookup_pool import OUTCOME_DEDUPLICATED, OUTCOME_SHARED, lookup_pool
from graph.state import RetrievalState, merge_by_model
from graph.token_usage import add_usage
from graph.tool_credentials import resolve_tool_credentials_and_settings, secrets_accessor
from graph.tools_runtime import credential_refs_for, make_tool_context, tools_for
from graph_tools.base import APPROVED_KEY, UNAVAILABLE_TOOLS_KEY, ToolResult

logger = logging.getLogger(__name__)

# Scratch-FS key layout — must stay in sync with graph/fs_tools.py's docs.
_FS_PREFIX_TEMPLATE = "customers/{customer_id}/agent-fs/{namespace}/"

# A tool result longer than this (node config "max_tool_result_chars", or
# "maxToolResultChars" on a step with its own tools) is spilled: full content
# to the scratch FS, a structure-preserving excerpt into loop_messages. Bounds
# per-round context growth AND checkpoint size.
_DEFAULT_MAX_TOOL_RESULT_CHARS = 8_000

# Reads of the scratch FS are never spilled, whatever the limit: spilling
# fs_read's result would hide the very file it reads, and its own `length`
# (at most 30,000 characters) already bounds what comes back.
_NEVER_SPILLED = frozenset({"fs_read", "fs_list"})

# Per-turn web-search budget (node config "max_web_searches"). Searches within
# budget run as issued. Once the turn's running total (scratch
# "web_search_calls", which survives durable resume) reaches it, fan-out stops
# paying: each LATER round still executes ONE web_search — so "refine and
# retry" always works and the model is never hard-stopped — while every other
# search call in that round is answered with the guidance below instead of
# hitting the search API. A round that crosses the boundary mid-round gets no
# such grace call: the model issued those parallel calls before seeing any
# budget message, so the extras are unrefined duplicates by construction. The
# worst case is budget + one search per remaining round, bounded by the
# graph's iteration limit — versus the unbounded N-per-round fan-out
# aggressive models otherwise produce.
_DEFAULT_MAX_WEB_SEARCHES = 3
_WEB_SEARCH_TOOL = "web_search"
# Must match WebSearchTool.credential_ref — the key under which the tool's
# credentials AND its customer settings live in CustomerToolCredentials.
_WEB_SEARCH_CREDENTIAL_REF = "WEB_SEARCH"

# HARD per-turn ceiling above which even the grace search is denied — the
# vendor-style cap (Anthropic max_uses / OpenAI max_tool_calls). Customer-set
# in Settings → Tools → Web Search (stored as the WEB_SEARCH item's settings
# "max_searches_per_turn", written by the proxy's tool-credentials API), node
# config "max_web_searches_hard" (or "maxWebSearchesHard" on a step with its
# own tools) as fallback, then this default. Clamped so a malformed stored
# value can never disable search outright.
_DEFAULT_MAX_WEB_SEARCHES_HARD = 5
_HARD_CAP_BOUNDS = (1, 20)
# Keep in sync with the proxy's CustomerCredentialsService validation and the
# react app's WebSearchToolSettings card.
_MAX_SEARCHES_SETTING = "max_searches_per_turn"

# Pool outcomes that answered a call without running the tool.
_POOLED_OUTCOMES = (OUTCOME_SHARED, OUTCOME_DEDUPLICATED)

_SPAWN_TOOL = "spawn_agent"


def _tool_step_name(tool_name: str) -> str:
    """The DBOS step a durable tool call records under; replay checks it, so a
    recovered run that reaches a different tool at the same id fails at once."""
    return f"tool_call:{tool_name}"


def _reserve_step():
    from dbos import DBOS

    return DBOS.reserve_step()


def _run_namespace() -> str:
    """The scratch-FS namespace of the durable run this code runs in."""
    from dbos import DBOS

    return hashlib.sha256(f"agent-fs|{DBOS.workflow_id}".encode()).hexdigest()[:32]


def _hard_search_cap(config: dict, web_search_settings: dict | None) -> int:
    raw = (web_search_settings or {}).get(_MAX_SEARCHES_SETTING)
    if raw is None:
        raw = config.get("max_web_searches_hard")
    try:
        cap = int(raw) if raw is not None else _DEFAULT_MAX_WEB_SEARCHES_HARD
    except (TypeError, ValueError):
        cap = _DEFAULT_MAX_WEB_SEARCHES_HARD
    return max(_HARD_CAP_BOUNDS[0], min(cap, _HARD_CAP_BOUNDS[1]))


def _search_budget_exhausted_message(cap: int) -> str:
    """Returned once the HARD cap is hit — terminal for the turn, phrased like
    the Tavily 432 handling so the model stops calling instead of retrying."""
    return (
        f"Web search is no longer available this turn: the per-message search "
        f"limit ({cap}) has been reached. Do not call web_search again — "
        "further calls will not run. Answer now from the results you already "
        "have, noting any gaps."
    )


def _search_budget_skip_message(total: int) -> str:
    """Returned INSTEAD of search results once the budget is spent and the
    round's single grace search (if any) is taken."""
    return (
        f"Web search skipped — this turn has already used {total} web "
        "search(es). Review the results you already have before searching "
        "again. If a specific fact is still missing, issue ONE refined query "
        "naming exactly that fact — a single refined search per round will run."
    )


def _search_budget_note(total: int) -> str:
    """Appended to the results of an over-budget search that did run."""
    return (
        f"\n\n[Note: this turn has now used {total} web search(es). "
        "Consolidate — answer from the results you have unless a specific "
        "fact is still missing.]"
    )

def _add_usage(total: dict | None, inc: dict | None) -> dict:
    summed = add_usage(total, inc)
    by_model = merge_by_model((total or {}).get("by_model"), (inc or {}).get("by_model"))
    return {**summed, "by_model": by_model} if by_model else summed



class _ChildWorkflowOrder:
    """Durable /runs only: orders what a round's spawn_agent children record
    on the PARENT workflow.

    Each child runs as a DBOS child workflow (graph/subagent.py), so its LLM
    steps are memoized against the child and the children run concurrently.
    But DBOS records each child's start, and later its result, under the
    parent's next step number (the start also derives the child's workflow id
    from it). A crash/redeploy replays the round, and every replayed record
    must get the same number, or a call would reattach to a sibling's child
    and the parent's next LLM step would land on another record. So, in the
    model's call order: all starts first, then the results — the children
    still run side by side; only the bookkeeping is ordered. A spawn call
    that ends without a child (a rejected prompt, an unknown profile) is
    released when it finishes, so it never holds up the later ones."""

    def __init__(self, seqs):
        seqs = sorted(seqs)
        self._started = {seq: asyncio.Event() for seq in seqs}
        self._collected = {seq: asyncio.Event() for seq in seqs}

    def slot(self, seq: int) -> "_ChildWorkflowSlot":
        return _ChildWorkflowSlot(self, seq)

    def release(self, seq: int) -> None:
        for events in (self._started, self._collected):
            if seq in events:
                events[seq].set()

    @staticmethod
    async def _wait(events: dict, before: int | None = None) -> None:
        for seq, event in events.items():
            if before is not None and seq >= before:
                break
            await event.wait()


class _ChildWorkflowSlot:
    """One spawn call's turns: `async with slot.start():` around starting its
    child, `async with slot.result():` around taking the child's result."""

    def __init__(self, order: _ChildWorkflowOrder, seq: int):
        self._order, self._seq = order, seq

    @asynccontextmanager
    async def start(self):
        await self._order._wait(self._order._started, before=self._seq)
        try:
            yield
        finally:
            self._order._started[self._seq].set()

    @asynccontextmanager
    async def result(self):
        await self._order._wait(self._order._started)
        await self._order._wait(self._order._collected, before=self._seq)
        try:
            yield
        finally:
            self._order._collected[self._seq].set()


def _truncate_for_context(content: str, max_chars: int, note: str) -> str:
    """Head + tail excerpt with an elision marker. The tail is kept because
    rendered source lists put the citation instruction last and summaries/
    conclusions tend to live at the end; the head keeps the preamble and the
    first source headers. Messages are never dropped and tool_call_id pairing
    is untouched — only this content string shrinks."""
    head = content[: int(max_chars * 0.6)]
    tail = content[len(content) - int(max_chars * 0.25):]
    omitted = len(content) - len(head) - len(tail)
    return f"{head}\n\n[... {omitted} characters omitted. {note}]\n\n{tail}"


def _spill_oversized(
    content: str, tool_name: str, seq: int, max_chars: int,
    store, fs_prefix: str, fs_read_enabled: bool,
) -> tuple[str, tuple[str, int] | None]:
    """Spill one oversized result: full content to the scratch FS, excerpt for
    the context. Returns (replacement_content, (fs_path, size) | None).
    A failed store write degrades to excerpt-only — the context budget wins."""
    path = f"results/{tool_name}_{seq}.txt"
    data = content.encode("utf-8")
    try:
        store.put(f"{fs_prefix}{path}", data, "text/plain; charset=utf-8", tags=SCRATCH_TAGS)
    except Exception as e:
        logger.error("Spill of %s result failed — %s", tool_name, e, exc_info=True)
        return (
            _truncate_for_context(
                content, max_chars,
                "The full output could not be saved — work with this excerpt.",
            ),
            None,
        )
    if fs_read_enabled:
        note = (
            f"Full output saved to scratch file '{path}' — use "
            f'fs_read(path="{path}", offset=…) to read the rest.'
        )
    else:
        note = f"Full output saved to scratch file '{path}'."
    return _truncate_for_context(content, max_chars, note), (path, len(data))

# First characters of each call's own result text kept for the activity panel
# (what the tool said, e.g. "No web results found" or a provider error).
_RESULT_EXCERPT_CHARS = 200

_CITATION_INSTRUCTION = (
    "Cite each claim inline with the bracketed number shown next to the source "
    "you drew it from, e.g. [1] or [2][3]. Never write your own Sources or "
    "References section — the application renders the numbered source list to "
    "the user from these entries. (A citation from your own knowledge still gets "
    "its `[n]: reference` line at the end of the answer.)"
)

_CITATION_MARKER = re.compile(r"\[(\d{1,3})\]")


def _shift_markers(text: str, base: int, count: int) -> str:
    """Shift a tool's own inline [n] markers (tool-local numbering 1..count) by
    the turn-global base, so they keep pointing at the same entries after
    _render_sources renumbers the list. Today only spawn_agent returns content
    that already carries markers — a subagent report citing its own sources.
    Bracketed numbers outside 1..count are left alone: they can't be citations
    of this tool's sources."""
    if base <= 0 or count <= 0 or not text:
        return text

    def _sub(m):
        n = int(m.group(1))
        return f"[{n + base}]" if 1 <= n <= count else m.group(0)

    return _CITATION_MARKER.sub(_sub, text)


def _render_sources(preamble: str, sources: list, base_index: int) -> str:
    """Render a tool's structured sources into a numbered block the model reads.

    Numbering is turn-global (starts at base_index + 1) so inline [n] markers
    stay unique across several tool calls in one turn and line up with the
    web_sources the client renders as links. [n] markers already inside the
    preamble (a subagent report) are shifted to match."""
    lines: list[str] = []
    if preamble:
        lines.append(_shift_markers(preamble, base_index, len(sources)))
        lines.append("")
    for offset, s in enumerate(sources, start=1):
        # A source without a page (a knowledge-base note) is named by its title alone.
        header = f"[{base_index + offset}] {s.title or ('' if s.url else '(untitled)')}"
        if s.url:
            header += f" ({s.url})"
        if s.published_date:
            header += f" — published {s.published_date}"
        lines.append(header)
        if s.content:
            lines.append(s.content)
        lines.append("")
    lines.append(_CITATION_INSTRUCTION)
    return "\n".join(lines).strip()


def _elapsed_ms(start: float) -> int:
    return int(round((time.perf_counter() - start) * 1000))


def _result_count(name: str, result) -> int | None:
    """How many sources a call found, for its "N results" line. A question
    to the person finds none: its result is the reply, so it has no count."""
    if result is None or name == ASK_USER_TOOL:
        return None
    return len(result.sources)


def _source_entry(index: int, source) -> dict:
    """The client-facing form of one numbered source: {index, title, url,
    origin} plus the site icon and publish date when the tool has them, and
    the ref of a source without a page (what the apps open instead)."""
    entry = {"index": index, "title": source.title, "url": source.url,
             "origin": getattr(source, "origin", "") or "web"}
    if getattr(source, "favicon", ""):
        entry["favicon"] = source.favicon
    if source.published_date:
        entry["published_date"] = source.published_date
    if getattr(source, "ref", None):
        entry["ref"] = dict(source.ref)
    return entry


def _step_text(state: RetrievalState, step_config: dict) -> str:
    """What a non-answering step wrote with its calls (its tool-round preamble)."""
    key = step_config.get("output_key")
    if not key:
        return ""
    value = state.get(key) if key in state else (state.get("scratch") or {}).get(key)
    return value if isinstance(value, str) else ""


def _asks_before_use(tool) -> bool:
    return getattr(tool, "asks_before_use", False) is True


def _approval_label(tool) -> str | None:
    label = getattr(tool, "approval_label", None)
    return label if isinstance(label, str) and label else None


def _resumable() -> bool:
    """The run can pause and be resumed: it has a checkpoint thread (a durable
    /runs run, Try it's included)."""
    try:
        from langgraph.config import get_config
        return bool((get_config().get("configurable") or {}).get("thread_id"))
    except RuntimeError:
        return False


def tool_executor(node_id: str | None = None):
    async def node(state: RetrievalState) -> dict:
        return await _execute(state, node_id)

    node.__name__ = "tool_executor"
    return node


async def _execute(state: RetrievalState, node_id: str | None) -> dict:
    calls = state.get("tool_calls") or []
    # Enabled for this request, resolved to instances. A name the model emitted
    # that is not enabled here is treated as caller-defined, exactly as before.
    enabled = await asyncio.to_thread(tools_for, state.get("builtin_tools") or [], state.get("customer_id"))
    by_name = {t.name: t for t in enabled}
    builtin_calls = [c for c in calls if c.get("name", "") in by_name]
    dropped = [c.get("name") for c in calls if c.get("name", "") not in by_name]
    if dropped:
        logger.warning(
            "Node tool_executor: dropping %d caller-defined call(s) %s from a mixed "
            "turn — the model may re-issue them after seeing the built-in results",
            len(dropped), dropped,
        )
    if not builtin_calls:
        logger.warning("Node tool_executor: routed here with no in-graph tool calls")
        return {"tool_calls": None}

    customer_id = state["customer_id"]
    logger.info(
        "Node tool_executor: START — customer=%s executing %s",
        customer_id, [c.get("name") for c in builtin_calls],
    )

    configs = state.get("node_configs", {})
    config = (configs.get(node_id) if node_id else None) or configs.get("TOOL_EXECUTOR") or {}

    # The LLM step whose calls these are. A step that lists its own tools has
    # its own history, its own web-search budget and its own result size; the
    # answering step without a list keeps the turn-wide ones it always had.
    tool_step = state.get("tool_step")
    step_config = (configs.get(tool_step) if tool_step else None) or {}
    own_tools_step = tool_step is not None and step_config.get("tools") is not None
    max_result_chars = int(config.get("max_tool_result_chars") or _DEFAULT_MAX_TOOL_RESULT_CHARS)
    if own_tools_step and step_config.get("maxToolResultChars") is not None:
        max_result_chars = int(step_config["maxToolResultChars"])
    answering_step = tool_step is None or step_config.get("output_key") == "generated_response"
    # "Ask before using": the tools whose calls the person approves first, as
    # this Tools step or the calling step flags them (graph.approvals). A flag
    # on a step without its own list still counts: the gate fails closed.
    ask_before = set(config.get("ask_before") or []) | set(step_config.get("ask_before") or [])
    ask_before.discard(ASK_USER_TOOL)
    search_counter_key = f"web_search_calls:{tool_step}" if own_tools_step else "web_search_calls"

    # One scratch-FS namespace per request, minted on the first executor round
    # and pinned in scratch so every later round — and every spawned subagent —
    # addresses the same space. Survives durable resume via the checkpoint.
    try:
        from graph.nodes.llm_node import _dbos_active

        durable = _dbos_active()
    except Exception:
        durable = False
    scratch_state = state.get("scratch") or {}
    # A durable run replays from START after a crash, so its namespace comes
    # from the run's id: the files its replayed calls wrote are where the new
    # calls look.
    fs_namespace = scratch_state.get("fs_namespace") or (_run_namespace() if durable else uuid.uuid4().hex)
    fs_prefix = _FS_PREFIX_TEMPLATE.format(customer_id=customer_id, namespace=fs_namespace)
    agent_depth = int(state.get("agent_depth") or 0)
    # The user message this run answers; its sibling per-model runs carry the
    # same id, which is what lets the lookup pool share results between them.
    # The scratch namespace doubles as the run identity inside the pool.
    turn_id = state.get("turn_id")
    # Tools whose provider refused this account earlier in the turn (see
    # UNAVAILABLE_TOOLS_KEY), possibly in a parent agent or a subagent: their
    # calls are answered with the recorded message and never run again.
    unavailable_tools: dict = scratch_state.get(UNAVAILABLE_TOOLS_KEY) or {}

    # Resolve every credential this turn needs in one pass, off the event loop
    # (DynamoDB + KMS through boto3 are blocking, and this process serves every
    # tenant on a single loop). A failure here must not abort the turn: tools
    # degrade on an empty credential map, so the model still gets an answer it
    # can act on. The same read carries each tool's plain per-customer settings
    # (Settings → Tools), consumed by the budget planning below — on failure
    # they fall back to defaults like the credentials do.
    refs = credential_refs_for(by_name[c["name"]] for c in builtin_calls)
    resolved: dict[str, dict] = {}
    tool_settings: dict[str, dict] = {}
    if refs:
        try:
            resolved, tool_settings = await asyncio.to_thread(
                resolve_tool_credentials_and_settings, customer_id, refs
            )
        except Exception as e:
            count("tool_credential_resolution_total", status="error")
            logger.error(
                "Node tool_executor: could not resolve tool credentials %s for "
                "customer=%s — tools will run without them (%s)",
                sorted(refs), customer_id, e, exc_info=True,
            )
        else:
            count("tool_credential_resolution_total", status="ok")

    # Web-search budget: decide per call, in the model's call order, BEFORE
    # dispatch — deterministic regardless of concurrent execution order.
    # "run" executes normally, "note" executes with a consolidation note
    # appended (the one over-budget grace search a fresh round is allowed),
    # "skip" never reaches the search API and returns refine guidance, and
    # "exhausted" — past the HARD cap — returns a terminal message with no
    # grace at all, the vendor-style ceiling for pathological loops.
    budget_config = dict(config)
    if own_tools_step and step_config.get("maxWebSearches") is not None:
        budget_config["max_web_searches"] = step_config["maxWebSearches"]
    if own_tools_step and step_config.get("maxWebSearchesHard") is not None:
        budget_config["max_web_searches_hard"] = step_config["maxWebSearchesHard"]
    search_budget = int(budget_config.get("max_web_searches") or _DEFAULT_MAX_WEB_SEARCHES)
    hard_search_cap = _hard_search_cap(budget_config, tool_settings.get(_WEB_SEARCH_CREDENTIAL_REF))
    prior_searches = int(scratch_state.get(search_counter_key) or 0)
    grace_available = prior_searches >= search_budget
    searches_run = 0
    call_modes: list[str] = []
    for call in builtin_calls:
        if call.get("name") != _WEB_SEARCH_TOOL:
            call_modes.append("run")
        elif prior_searches + searches_run >= hard_search_cap:
            call_modes.append("exhausted")
        elif prior_searches + searches_run < search_budget:
            call_modes.append("run")
            searches_run += 1
        elif grace_available:
            call_modes.append("note")
            searches_run += 1
            grace_available = False
        else:
            call_modes.append("skip")
    searches_after_round = prior_searches + searches_run
    denied = call_modes.count("skip") + call_modes.count("exhausted")
    if denied:
        logger.info(
            "Node tool_executor: web-search budget (soft=%d hard=%d) reached for "
            "customer=%s — %d of %d search call(s) denied this round (%d exhausted)",
            search_budget, hard_search_cap, customer_id,
            denied, denied + searches_run, call_modes.count("exhausted"),
        )

    # The similarity tool's threshold: the step's own, else its Tools step's,
    # read like the web-search budget above.
    similarity_threshold = config.get("similarity_threshold")
    if own_tools_step and step_config.get("similarityThreshold") is not None:
        similarity_threshold = step_config["similarityThreshold"]

    context = make_tool_context(customer_id, secrets=secrets_accessor(resolved))

    # Durable /runs path: spawned children run as DBOS child workflows whose
    # starts and results this run records in call order (_ChildWorkflowOrder).
    child_order = (
        _ChildWorkflowOrder(
            seq for seq, call in enumerate(builtin_calls, start=1)
            if call.get("name") == _SPAWN_TOOL
        )
        if durable else None
    )

    async def _spawn(profile: dict, prompt: str, child_slot=None) -> dict:
        # Imported lazily: subagent builds a child graph from llm_node + THIS
        # module, so a module-level import would be a cycle.
        from graph.subagent import run_subagent

        # A helper can't pause to ask, so it never gets a tool this step
        # flags "Ask before using".
        # The namespace this round uses, which the first round only just minted.
        parent = {**state, "scratch": {**scratch_state, "fs_namespace": fs_namespace},
                  "ask_before_tools": sorted(ask_before | {n for n, t in by_name.items() if _asks_before_use(t)})}
        return await run_subagent(
            parent, profile, prompt, agent_depth + 1,
            child_slot=child_slot,
        )

    context.runtime.update({
        "fs_namespace": fs_namespace,
        "fs_prefix": fs_prefix,
        "depth": agent_depth,
        "subagents": config.get("subagents") or [],
        "library_only": bool(config.get("library_helpers_only")),
        "spawn": _spawn,
        # Who a Mac-run server's dialog says asks.
        "agent_name": agent_name_of(configs),
        # Consent flag for memory tools (search_memories): mirrors the
        # request's governance decision so the tool can refuse on paths where
        # it is bound without consent (notably subagents, whose state pins
        # memory_enabled=False).
        "memory_enabled": bool(state.get("memory_enabled")),
        # Scope and usage-log keys for search_memories (see MemoryContext).
        "memory_context": state.get("memory_context"),
        # The thread the proxy sent (see ContextWindow): what knowledge search
        # leaves out and the turns read_conversation_turn can read.
        "context_window": state.get("context_window"),
        "similarity_threshold": similarity_threshold,
    })

    # The assistant turn that made the calls, replayed to the model next
    # iteration together with the results below.
    preamble = state.get("generated_response") if answering_step else _step_text(state, step_config)
    loop_messages: list[dict] = [{
        "role": "assistant",
        "content": preamble or "",
        "tool_calls": builtin_calls,
    }]
    artifacts: list[dict] = []
    # Turn-global citation numbering: sources already emitted by earlier
    # TOOL_EXECUTOR rounds this turn set the base, so [n] markers never collide
    # across rounds. tool_sources is a plain overwrite field (see state.py), so
    # `running` starts wherever the previous round left off.
    prior_sources: list[dict] = state.get("tool_sources") or []
    new_sources: list[dict] = []
    running = len(prior_sources)
    # One entry per call, in the model's call order: the facts the activity
    # panel shows for it (what ran, how the budget treated it, what came back).
    calls_trace: list[dict] = []

    # The person's answers, before any other tool runs: the pause is the
    # Human check's interrupt, and a resumed round re-runs this node from the
    # top, so nothing may have run yet. Each question, and each call to a tool
    # flagged "Ask before using", asked in turn, in the model's order. A gated
    # call runs only once approved, with exactly the arguments shown; one that
    # can't be asked (a run that can't pause) doesn't run: the gate fails closed.
    # A tool whose owner asks before every agent call (a Mac-run server's
    # setting) is gated the same way, offers no Ask for changes, and a call
    # that isn't approved ends the step instead of letting the model go on.
    answers: dict[int, str] = {}
    decided: dict[int, approvals.Answer] = {}
    can_ask = _resumable()
    owner_gated = {seq for seq, call in enumerate(builtin_calls, start=1)
                   if _asks_before_use(by_name[call.get("name", "")])}
    gated = [seq for seq, call in enumerate(builtin_calls, start=1)
             if call.get("name") in ask_before or seq in owner_gated]
    for seq, call in enumerate(builtin_calls, start=1):
        if seq in gated:
            label = _approval_label(by_name[call.get("name", "")]) or approvals.tool_label(call.get("name", ""))
            if not can_ask:
                decided[seq] = approvals.Answer(approvals.REJECT, refused="the run can't pause here")
            else:
                request = approvals.tool_approval_request(
                    node=node_id or "TOOL_EXECUTOR", name="Tools", call_id=call.get("id", ""),
                    tool=call.get("name", ""),
                    label=label,
                    args=call.get("args") or {}, index=gated.index(seq) + 1, count=len(gated),
                    can_change=seq not in owner_gated)
                logger.info("Node tool_executor: asking to run %s (call %s)", call.get("name"), call.get("id"))
                decided[seq] = approvals.read_answer(request, interrupt(request))
            if decided[seq].refused:
                logger.info("Node tool_executor: call %s counted as Reject (%s)", call.get("id"), decided[seq].refused)
            if decided[seq].decision != approvals.APPROVE:
                answers[seq] = approvals.declined_result(decided[seq])
                if seq in owner_gated:
                    await report_call({
                        "id": call.get("id", ""), "step": tool_step, "seq": seq, "name": call.get("name", ""),
                        "mode": "run", "duration_ms": 0, "result_count": None, "error": None,
                        "asked": approvals.asked(decided[seq]),
                    })
                    count("tool_execution_total", status="denied", tool=call.get("name", ""))
                    raise approvals.ToolCallDenied("TOOL_CALL_DENIED", tool=label)
            continue
        if call.get("name") != ASK_USER_TOOL:
            continue
        question = " ".join(str((call.get("args") or {}).get("question") or "").split())
        if not can_ask or not question:
            answers[seq] = UNAVAILABLE_TEXT if not can_ask else "Ask a question to get a reply."
            continue
        logger.info("Node tool_executor: asking the person (call %s)", call.get("id"))
        value = interrupt({"type": ASK_USER_TOOL, "node": node_id or "TOOL_EXECUTOR",
                           "prompt": question, "call_id": call.get("id", ""),
                           "request_id": call.get("id", "")})
        answers[seq] = reply_text(value)

    # Durable /runs path: the step id each call that reaches its tool runs at,
    # drawn here, in call order, before any of them starts.
    tool_steps: dict = {}
    if durable and not state.get("branch_key"):
        for seq, (call, mode) in enumerate(zip(builtin_calls, call_modes), start=1):
            name = call.get("name", "")
            if (seq not in answers and name != _SPAWN_TOOL
                    and name not in unavailable_tools and mode not in ("exhausted", "skip")):
                tool_steps[seq] = _reserve_step()

    async def _run_one(seq: int, call: dict, mode: str = "run"):
        """Execute one call with per-call error isolation. Returns
        (result | None, error | None, duration_ms) — never raises, so one
        failing tool can neither stop the others nor abort the turn. mode
        "skip" short-circuits a budget-exhausted web_search without touching
        the search API; "note" executes but appends the consolidation note."""
        try:
            result, error, duration_ms = await _execute_one(seq, call, mode)
        finally:
            # A spawn call that ended without starting a child (a rejected
            # prompt, an unknown profile) must not hold up the later ones.
            if child_order is not None:
                child_order.release(seq)
        await report_call({
            "id": call.get("id", ""),
            "step": tool_step,
            "seq": seq,
            "name": call.get("name", ""),
            "mode": mode,
            "duration_ms": duration_ms,
            "result_count": None if seq in decided and seq in answers else _result_count(call.get("name", ""), result),
            "error": error,
            **({"asked": approvals.asked(decided[seq])} if seq in decided else {}),
        })
        return result, error, duration_ms

    async def _execute_one(seq: int, call: dict, mode: str):
        name = call.get("name", "")
        # The person's reply, or a gated call they didn't approve: nothing runs.
        if seq in answers:
            count("tool_execution_total", status="declined" if seq in decided else "ok", tool=name)
            return ToolResult(content=answers[seq]), None, 0
        # Ahead of the budget answers: "issue ONE refined query" would invite
        # the very retry the refusal rules out. The call still counted toward
        # the budget above, like every search the model asks for, so the
        # activity panel's tally matches the budget the trace reports.
        if name in unavailable_tools:
            count("tool_execution_total", status="unavailable", tool=name)
            return ToolResult(content=unavailable_tools[name]), None, 0
        if mode == "exhausted":
            count("tool_execution_total", status="budget_exhausted", tool=name)
            return ToolResult(content=_search_budget_exhausted_message(hard_search_cap)), None, 0
        if mode == "skip":
            count("tool_execution_total", status="budget_skipped", tool=name)
            return ToolResult(content=_search_budget_skip_message(searches_after_round)), None, 0
        tool = by_name[name]
        args = call.get("args") or {}
        call_context = context
        if seq in owner_gated:
            call_context = replace(context, runtime={**context.runtime, APPROVED_KEY: True})
        if child_order is not None and name == _SPAWN_TOOL:
            call_context = replace(context, runtime={
                **context.runtime,
                "spawn": partial(_spawn, child_slot=child_order.slot(seq)),
            })

        async def invoke():
            """Runs the tool; never raises, so a failed call is recorded too
            and a recovered run replays the failure instead of retrying it."""
            started = time.perf_counter()
            try:
                if getattr(tool, "shareable", False):
                    result, outcome = await lookup_pool.execute(
                        turn_id, name, fs_namespace, args, lambda: tool.run(args, call_context)
                    )
                    status = "pooled" if outcome in _POOLED_OUTCOMES else "ok"
                else:
                    result = await tool.run(args, call_context)
                    status = "ok"
                count("tool_execution_total", status=status, tool=name)
                return result, None, _elapsed_ms(started)
            except Exception as e:
                count("tool_execution_total", status="error", tool=name)
                logger.error("Node tool_executor: %s failed — %s", name, e, exc_info=True)
                # The text reaches the model, the checkpoint and the activity log;
                # an upstream refusing a credential tends to quote it (UA-504).
                return None, redact(str(e)) or type(e).__name__, _elapsed_ms(started)
            finally:
                observe("tool_execution_duration_seconds", time.perf_counter() - started, tool=name)

        step = tool_steps.get(seq)
        if step is not None:
            result, error, duration_ms = await step.run_async({"name": _tool_step_name(name)}, invoke)
        else:
            result, error, duration_ms = await invoke()
        if result is not None and mode == "note":
            result.content = (result.content or "") + _search_budget_note(searches_after_round)
        return result, error, duration_ms

    # All of a turn's calls run CONCURRENTLY — three web searches (or three
    # spawned subagents) take one round-trip, not three. Post-processing below
    # stays sequential in the model's call order, which is what keeps citation
    # numbering and loop_messages deterministic. The durable /runs path is no
    # exception: each call records at the step id reserved for it above, and
    # spawn_agent's children run as child workflows with ordered bookkeeping. (Running them inline
    # here, one after another, made a 5-way fan-out take 5 children's time
    # before the parent could answer — 7+ minutes in production.)
    outcomes = await asyncio.gather(
        *(_run_one(i, c, m) for i, (c, m) in enumerate(zip(builtin_calls, call_modes), start=1))
    )

    # Accumulated across the round, merged into the update once at the end.
    round_scratch: dict = {}
    round_usage: dict | None = None
    spilled_files: dict[str, int] = {}
    fs_read_enabled = "fs_read" in by_name

    for seq, (call, mode, (result, error, duration_ms)) in enumerate(
        zip(builtin_calls, call_modes, outcomes), start=1
    ):
        name = call.get("name", "")
        args = call.get("args") or {}
        call_sources_start = len(new_sources)
        if error is not None:
            content = f"Error executing {name}: {error}"
        else:
            content = result.content
            artifacts.extend(a.to_dict() for a in result.artifacts)
            if result.sources:
                # The host owns numbering and rendering — tools return a bare
                # preamble + structured sources (see ToolResult / Source).
                content = _render_sources(result.content, result.sources, running)
                for offset, s in enumerate(result.sources, start=1):
                    new_sources.append(_source_entry(running + offset, s))
                running += len(result.sources)
            # Tool-declared state changes (todo list, fs index entries) and
            # LLM spend (a spawned subagent's) fold into the round's totals.
            for key, value in (result.state_patch or {}).items():
                if isinstance(value, dict) and isinstance(round_scratch.get(key), dict):
                    round_scratch[key] = {**round_scratch[key], **value}
                else:
                    round_scratch[key] = value
            if result.usage:
                round_usage = _add_usage(round_usage, result.usage)
            # Oversized results spill to the scratch FS: the model gets a
            # structure-preserving excerpt plus the path to the full output.
            if name not in _NEVER_SPILLED and len(content) > max_result_chars:
                content, spilled = await asyncio.to_thread(
                    _spill_oversized, content, name, seq, max_result_chars,
                    context.store, fs_prefix, fs_read_enabled,
                )
                if spilled:
                    spilled_files[spilled[0]] = spilled[1]
        loop_messages.append({
            "role": "tool",
            "tool_call_id": call.get("id", ""),
            "content": content,
        })
        call_entry = {
            "id": call.get("id", ""),
            "step": tool_step,
            "seq": seq,
            "name": name,
            "args": args,
            "mode": mode,
            "duration_ms": duration_ms,
            # A gated call the person didn't approve never ran: no results to count.
            "result_count": None if seq in decided and seq in answers else _result_count(name, result),
            "result_excerpt": (result.content or "")[:_RESULT_EXCERPT_CHARS] if result is not None else None,
            # This call's own slice of new_sources — reuses the already-numbered
            # entries above rather than re-deriving titles/urls from result.sources.
            "sources": new_sources[call_sources_start:],
            "artifacts": [a.to_dict() for a in result.artifacts] if result else [],
            "error": error,
        }
        if seq in decided:
            # A call flagged "Ask before using": the person's answer to it.
            call_entry["asked"] = approvals.asked(decided[seq])
        if result is not None and result.details:
            # Structured extras (e.g. a subagent's own step trace) for the
            # thinking panel — never part of what the model sees.
            call_entry["details"] = result.details
        calls_trace.append(call_entry)

    logger.info(
        "Node tool_executor: END — %d call(s) executed, %d artifact(s), %d source(s)",
        len(builtin_calls), len(artifacts), len(new_sources),
    )
    # Scratch update: the FS namespace is pinned EVERY round (a spawned child
    # or a later round must address the same space even if nothing was written
    # yet), plus whatever the tools patched. fs_files and unavailable_tools
    # merge over their prior maps — scratch's reducer is last-writer-wins per
    # key, so the full accumulated map is written each time, like tool_sources.
    if spilled_files:
        round_scratch["fs_files"] = {**round_scratch.get("fs_files", {}), **spilled_files}
    for key in ("fs_files", UNAVAILABLE_TOOLS_KEY):
        if key in round_scratch:
            round_scratch[key] = {**(scratch_state.get(key) or {}), **round_scratch[key]}
    if searches_run:
        # Running per-turn search total, read back by the next round's budget
        # planning. Written AFTER tool state_patches so no tool can reset it.
        round_scratch[search_counter_key] = searches_after_round
    scratch_update = {"fs_namespace": fs_namespace, **round_scratch}
    trace_entry = {
        "node": "TOOL_EXECUTOR",
        "calls": calls_trace,
    }
    if any(c.get("name") == _WEB_SEARCH_TOOL for c in builtin_calls):
        trace_entry["budget"] = {"used": searches_after_round, "max": hard_search_cap}
    if "todos" in round_scratch:
        # The round updated the plan — surface the current checklist on this
        # step so the activity log carries it (and the proxy persists it)
        # with the rest of the turn's activity.
        trace_entry["todos"] = round_scratch["todos"]
    if tool_step is not None:
        for entry in loop_messages:
            entry["step"] = tool_step
    update: dict = {
        "loop_messages": loop_messages,
        "generated_artifacts": artifacts,
        # Consumed: the next generator run decides whether more calls are needed.
        "tool_calls": None,
        "tool_step": None,
        "scratch": scratch_update,
        "trace": [trace_entry],
    }
    if answering_step:
        # Cleared so a failing follow-up generation can't surface the pre-tool
        # preamble as if it were the final answer. Another step's tool round
        # leaves the answer alone.
        update["generated_response"] = None
    if round_usage:
        # LLM spend incurred INSIDE tools (spawned subagents) joins the run's
        # usage channel — the reducer accumulates it with the nodes' own.
        update["usage"] = round_usage
    if new_sources:
        # Full accumulated snapshot (prior + this round) with turn-global
        # indices, so the streaming layer emits the complete citable set in one
        # web_sources event and the proxy's last-write-wins capture keeps all of
        # it across multiple search rounds.
        update["tool_sources"] = prior_sources + new_sources
    return update
