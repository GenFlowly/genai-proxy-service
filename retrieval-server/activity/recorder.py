"""LangGraph `astream_events` (v2) → activity events.

One recorder per turn. `streaming.stream_events_dicts` calls `observe` with
every graph event, in order, and forwards what comes back; the durable /runs
path keeps one recorder across human-input resumes and calls `pause` /
`resume` around the wait so waiting time is not counted.

Only the top-level graph's nodes become steps. A subagent's own graph runs
inside a tool call and its events surface in the same stream; they are
ignored here, and the subagent's trace reaches the panel through the call's
`details` instead.
"""
import json
import re
import time
from typing import Callable, Optional

from activity import schema
from graph import route as route_step
from graph.reply_text import StreamedReplies

# Bounds each developer excerpt; the persisted log shares a 400 KB DynamoDB item.
_DEVELOPER_TEXT_LIMIT = 1500
# A test run's log is never stored, so the editor gets each step's whole output.
_TEST_RUN_TEXT_LIMIT = 50_000
# What a step writes about its run rather than as its output.
_RUN_KEYS = frozenset({"trace", "usage", "rounds", "tool_step", "tool_calls", "error", "scratch"})
_RUN_SCRATCH_KEYS = frozenset({"compaction"})
# Scratch an Approval step keeps for the run itself, not for later steps.
_RUN_SCRATCH_PREFIXES = ("approval:", "feedback:")
# Caps of a step.detail's texts.
_DETAIL_LIMITS = {"system": 50_000, "prompt": 100_000, "response": 100_000}
# The least turn time between two step.text snapshots of one step.
_TEXT_INTERVAL_S = 0.4
# An llm step's template placeholders (graph.nodes.llm_node._render_template).
_PLACEHOLDER_RE = re.compile(r"\{(\w+(?:\.\w+)*)\}")
# Placeholders whose value is the person's question.
_QUESTION_KEYS = frozenset({"original_query", "query"})
# Placeholders the step fills itself, from no earlier step.
_UNSOURCED_KEYS = frozenset({"current_date", "web_context"})
# Computed placeholders -> the state keys they are built from, in preference order.
_COMPUTED_FROM = {"context": ("ranked_results", "retrieval_results"), "chunks_text": ("retrieval_results",),
                  "query": ("rewritten_query",)}


def stop_reason_of(output) -> str:
    """The vendor's raw finish reason for one LLM call, lowercased, or "".

    stop_reason on Anthropic, finish_reason on OpenAI chat completions and
    Gemini. The OpenAI Responses API (the gpt-5 family) reports a `status`
    instead: "completed" is a normal stop, "incomplete" carries its reason
    (max_output_tokens, content_filter) in `incomplete_details`. A refusal
    returns empty content and no exception, so the stream surfaces this to
    explain an empty reply."""
    meta = getattr(output, "response_metadata", None) or {}
    reason = meta.get("stop_reason") or meta.get("finish_reason") or ""
    if not reason and isinstance(meta.get("status"), str):
        details = meta.get("incomplete_details") or {}
        if meta["status"] == "completed":
            reason = "stop"
        elif meta["status"] == "incomplete":
            reason = (details.get("reason") if isinstance(details, dict) else None) or "incomplete"
        else:
            reason = meta["status"]
    return reason.lower() if isinstance(reason, str) else ""


def chunk_text(chunk) -> str:
    """The plain text of one streamed chunk. With tools bound, providers stream
    tool-call argument deltas as block lists; only text blocks count."""
    content = getattr(chunk, "content", None)
    if isinstance(content, list):
        return "".join(
            b.get("text", "") for b in content
            if isinstance(b, dict) and b.get("type") == "text"
        )
    return content if isinstance(content, str) else ""


def chunk_calls_tool(chunk) -> bool:
    """True for a streamed chunk that carries part of a tool call."""
    if getattr(chunk, "tool_call_chunks", None):
        return True
    content = getattr(chunk, "content", None)
    return isinstance(content, list) and any(
        isinstance(b, dict) and b.get("type") in ("tool_use", "tool_call_chunk", "function_call")
        for b in content
    )


def _harness():
    """(compaction system prompt, round-line test, recalled-memories stripper)
    of graph.nodes.llm_node, imported on first use: llm_node imports graph
    modules that import this package."""
    from graph.nodes.llm_node import COMPACTION_SYSTEM, is_round_line, strip_recalled_memories
    return COMPACTION_SYSTEM, is_round_line, strip_recalled_memories


def _role(message) -> str:
    role = (message.get("role") or message.get("type")) if isinstance(message, dict) else getattr(message, "type", "")
    return {"user": "human", "assistant": "ai"}.get(role, role or "")


def message_text(message) -> str:
    """The text of one model-call message: its string content, or its text
    blocks joined (images and documents carry none)."""
    content = message.get("content") if isinstance(message, dict) else getattr(message, "content", None)
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        return "\n".join(b if isinstance(b, str) else b.get("text", "") for b in content
                         if isinstance(b, str) or (isinstance(b, dict) and b.get("type") == "text"))
    return ""


def model_call(messages) -> dict:
    """What one model call sent: {system, prompt, history, compaction,
    recalled}. `prompt` is the last human message that isn't the tool loop's
    round line (the rendered input template), without the recalled memories
    that ride in front of it (`recalled` says whether they did), `history` the
    messages between the system message and it, and `compaction` marks the
    call that summarizes a long tool loop's earlier rounds rather than running
    the step."""
    compaction_system, is_round_line, strip_recalled_memories = _harness()
    if messages and isinstance(messages[0], (list, tuple)):
        messages = messages[0]
    messages = list(messages or [])
    roles = [_role(m) for m in messages]
    texts = [message_text(m) for m in messages]
    leading = next((i for i, r in enumerate(roles) if r != "system"), len(roles))
    system = "\n\n".join(texts[:leading])
    at = next((i for i in range(len(roles) - 1, -1, -1)
               if roles[i] == "human" and not is_round_line(texts[i])), None)
    prompt, recalled = strip_recalled_memories(texts[at]) if at is not None else ("", False)
    return {"system": system, "prompt": prompt,
            "history": max(0, at - leading) if at is not None else 0,
            "compaction": system == compaction_system, "recalled": recalled}


def output_fields(raw) -> Optional[list]:
    """An llm step's output contract (its config `output`, a list or the
    JSON of one) as [{key, label, type, choices?, fields?}], or None."""
    if isinstance(raw, str):
        try:
            raw = json.loads(raw)
        except ValueError:
            return None
    if not isinstance(raw, list):
        return None
    out = []
    for field in raw:
        if not isinstance(field, dict) or not field.get("key"):
            continue
        kind = field.get("type") or "text"
        entry = {"key": field["key"], "label": field.get("label") or field["key"], "type": kind}
        if kind == "choice":
            entry["choices"] = list(field.get("choices") or [])
        if kind == "list" and field.get("fields"):
            entry["fields"] = output_fields(field["fields"]) or []
        out.append(entry)
    return out or None


def written_keys(output) -> list:
    """The keys a node's output wrote for later steps: its values, not its run facts."""
    if not isinstance(output, dict):
        return []
    keys = [k for k, v in output.items() if k not in _RUN_KEYS and v is not None]
    scratch = output.get("scratch")
    if isinstance(scratch, dict):
        keys += [k for k, v in scratch.items()
                 if k not in _RUN_SCRATCH_KEYS and not k.startswith(_RUN_SCRATCH_PREFIXES) and v is not None]
    return keys


def kind_of(node_type: str) -> str:
    key = (node_type or "").upper()
    if key == "MEMORY":
        return schema.KIND_MEMORY
    if key == "TOOL_EXECUTOR":
        return schema.KIND_TOOLS
    if key == "HUMAN_INPUT":
        return schema.KIND_INPUT
    if key == "APPROVAL":
        return schema.KIND_APPROVAL
    if key == "CODING_AGENT":
        return schema.KIND_CODING
    return schema.KIND_LLM


def _is_nested(event: dict) -> bool:
    """True for events from a graph invoked inside one of this graph's nodes
    (a subagent): LangGraph joins nested checkpoint namespaces with '|'."""
    return "|" in ((event.get("metadata") or {}).get("langgraph_checkpoint_ns") or "")


class _Step:
    __slots__ = ("id", "kind", "node", "name", "started", "first_token_ms", "calling", "text_chars", "writing",
                 "place", "writers", "calls", "prompted", "draft", "draft_chars", "draft_at", "draft_full")

    def __init__(self, step_id: str, kind: str, node: str, name: str, started: float,
                 place: str = "", writers: Optional[dict] = None):
        # Elapsed turn time (seconds, pauses excluded) when the step started.
        self.id = step_id
        self.kind = kind
        self.node = node
        self.name = name
        self.started = started
        self.first_token_ms: Optional[int] = None
        self.calling = False
        self.text_chars = 0
        self.writing = False
        # The node in its place (_place_key): steps that share it compare prompts.
        self.place = place or node
        # key -> the node that last wrote it, as the step started.
        self.writers = writers or {}
        # model_call() of each model call the step made, in order.
        self.calls: list[dict] = []
        self.prompted = False
        # The text written so far (first TEXT_EXCERPT_CHARS), for step.text.
        self.draft = ""
        self.draft_chars = 0
        self.draft_at: Optional[float] = None
        self.draft_full = False


def _place_key(node: str, branch_fields: dict) -> str:
    """The node in its place: its For each branch, Parallel branch or Loop
    pass (_branch_fields); top-level steps share one. Steps of one node in
    one place compare their prompts, so a tool loop's later rounds carry
    none, while each For each item gets its own even when the text is the same."""
    if branch_fields.get("forEach"):
        return f"{node}@{branch_fields['forEach']}#{branch_fields.get('branch')}"
    if branch_fields.get("loop"):
        return f"{node}@{branch_fields['loop']}/{branch_fields.get('pass')}"
    if branch_fields.get("parallel"):
        return f"{node}@{branch_fields['parallel']}#{branch_fields.get('branch')}"
    return node


# Node types that structure the run rather than show as steps.
_FLOW_TYPES = ("PARALLEL", "FOR_EACH", "LOOP", route_step.ROUTE)


# Set on a step's run config: where its route by value can go.
ROUTE_OUT_KEY = "route_out"


def _edges(graph_record: dict) -> dict:
    raw = (graph_record or {}).get("edges") or "{}"
    try:
        edges = json.loads(raw) if isinstance(raw, str) else raw
    except ValueError:
        return {}
    return edges if isinstance(edges, dict) else {}


def value_routes(graph_record: dict) -> dict:
    """step -> {key, type, routes} for every route by value (bool,
    list_empty or value) and every Route step's rules edge (key "") in the
    graph's edges; tool loops aren't routes."""
    out = {}
    for edge in _edges(graph_record).get("conditional_edges") or []:
        ctype = edge.get("condition_type", "bool")
        if ctype == "tool_route" or not edge.get("from"):
            continue
        if ctype != route_step.RULES and not edge.get("condition_key"):
            continue
        out[edge["from"]] = {"key": edge.get("condition_key") or "", "type": ctype, "routes": edge.get("routes") or {}}
    return out


def attach_routes(graph_record: dict, node_configs: dict) -> None:
    """Puts each step's route (value_routes) on its run config, where
    routes_of finds it again from the run's node_configs."""
    for step, route in value_routes(graph_record).items():
        node_configs[step] = {**(node_configs.get(step) or {}), ROUTE_OUT_KEY: route}


# Set on a step's run config: its place in the order the graph reaches its steps.
STEP_ORDER_KEY = "step_order"


def step_order(graph_record: dict, node_configs: dict) -> list[str]:
    """Every node the graph reaches, in the order it reaches them:
    breadth-first from the entry point over plain and conditional edges
    (every route target), a For each, Loop or Parallel step's inner steps
    (config "steps" / "branches") right after it. Each node once."""
    edges = _edges(graph_record)
    following: dict[str, list[str]] = {}
    for edge in edges.get("edges") or []:
        following.setdefault(edge.get("from"), []).append(edge.get("to"))
    for edge in edges.get("conditional_edges") or []:
        following.setdefault(edge.get("from"), []).extend((edge.get("routes") or {}).values())
    entry = (graph_record or {}).get("entryPoint")
    order: list[str] = []
    seen: set = set()

    def visit(node) -> None:
        if not node or node == "__end__" or node in seen:
            return
        seen.add(node)
        order.append(node)
        config = (node_configs or {}).get(node) or {}
        inner = list(config.get("steps") or []) + [s for branch in config.get("branches") or [] for s in branch or []]
        for step in inner:
            visit(step)

    queue = [entry]
    while queue:
        node = queue.pop(0)
        if node in seen or not node:
            continue
        visit(node)
        queue.extend(following.get(node) or [])
    return order


def attach_step_order(graph_record: dict, node_configs: dict) -> None:
    """Puts each node's place in step_order on its run config, where
    planned_steps finds it again from the run's node_configs."""
    for index, node in enumerate(step_order(graph_record, node_configs)):
        node_configs[node] = {**(node_configs.get(node) or {}), STEP_ORDER_KEY: index}


def planned_steps(node_configs: Optional[dict], node_type_map: dict, node_name_map: dict) -> Optional[list]:
    """The steps people see (kind llm, memory or input; no flow step, no
    Tools step), as [{node, name, kind}] in the order the graph reaches them,
    for turn.start; None when the run's configs carry no order."""
    placed = sorted((c[STEP_ORDER_KEY], node) for node, c in (node_configs or {}).items()
                    if isinstance(c, dict) and isinstance(c.get(STEP_ORDER_KEY), int))
    if not placed:
        return None
    out = []
    for _, node in placed:
        node_type = node_type_map.get(node)
        if node_type is None or node_type in _FLOW_TYPES or kind_of(node_type) == schema.KIND_TOOLS:
            continue
        out.append({"node": node, "name": node_name_map.get(node) or node_type, "kind": kind_of(node_type)})
    return out


def routes_of(node_configs: Optional[dict]) -> dict:
    return {step: c[ROUTE_OUT_KEY] for step, c in (node_configs or {}).items()
            if isinstance(c, dict) and c.get(ROUTE_OUT_KEY)}


def _route_taken(route: dict, output: dict, names: dict) -> Optional[dict]:
    """The route a finished step's output sends the run down, as the router decides it."""
    if route.get("type") == route_step.RULES:
        return None
    key = route["key"]
    if key in output:
        value = output[key]
    elif key in (output.get("scratch") or {}):
        value = output["scratch"][key]
    else:
        return None
    routes = route.get("routes") or {}
    if route["type"] == "value":
        label = "" if value is None else str(value)
    elif route["type"] == "list_empty":
        label = "true" if not value else "false"
    else:
        label = "true" if value else "false"
    target = routes.get(label) or routes.get("__default__")
    if not target:
        return None
    return {"key": key, "value": label, "to": "End" if target == "__end__" else names.get(target, target)}


class ActivityRecorder:
    def __init__(
        self,
        node_type_map: Optional[dict] = None,
        node_name_map: Optional[dict] = None,
        streaming_nodes: Optional[set] = None,
        structured_output: bool = False,
        started_at: Optional[float] = None,
        clock: Callable[[], float] = time.monotonic,
        branches: Optional[dict] = None,
        routes: Optional[dict] = None,
        test_run: bool = False,
        node_configs: Optional[dict] = None,
    ):
        self._types = node_type_map or {}
        # node id -> its run config (input_template, output, output_key, a flow step's steps)
        self._configs = node_configs or {}
        # step id -> {key, type, routes} for a step that routes by a value or a Route step
        self._routes = routes or {}
        # step id -> {"parallel": id, "branch": n} for steps inside a Parallel step
        self._branches = branches or {}
        self._names = node_name_map or {}
        self._planned = planned_steps(self._configs, self._types, self._names)
        self._in_for_each = {s for n, t in self._types.items() if t == "FOR_EACH"
                             for s in (self._configs.get(n) or {}).get("steps") or []}
        self._streaming = streaming_nodes or set()
        self._structured = structured_output
        self._test_run = test_run
        self._clock = clock
        self._t0 = started_at if started_at is not None else clock()
        self._paused_total = 0.0
        self._paused_at: Optional[float] = None
        self._begun = False
        self._finished = False
        self._cited: Optional[list] = None
        self._occurrences: dict[str, int] = {}
        self._open: dict[str, _Step] = {}        # correlation key -> step
        self._open_by_node: dict[str, list[str]] = {}  # node -> correlation keys, oldest first
        self._held: dict[str, str] = {}                # node -> key of its step waiting on the Mac app
        self._writers: dict[str, str] = {}             # key -> the node that last wrote it this turn
        self._memories_block = ""
        # The CORE part, once a MEMORY node wrote the split blocks; None means
        # the whole memories_block rides on the system prompt (older state).
        self._core_memories_block: Optional[str] = None
        self._last_prompt: dict[str, str] = {}         # _place_key -> the last step.prompt's text
        self._last_detail: dict[str, dict] = {}        # _place_key -> the last step.detail's system, prompt
        self._replies = StreamedReplies()             # a phased reply's answer text, as it streams

    # ----- clock -------------------------------------------------------------

    def _elapsed(self) -> float:
        now = self._clock()
        paused = self._paused_total + ((now - self._paused_at) if self._paused_at is not None else 0.0)
        return max(0.0, now - self._t0 - paused)

    def _at(self) -> int:
        return int(round(self._elapsed() * 1000))

    # ----- lifecycle ---------------------------------------------------------

    def begin(self) -> list[dict]:
        if self._begun:
            return []
        self._begun = True
        return [schema.turn_start(0, steps=self._planned)]

    def pause(self) -> list[dict]:
        """The run waits on a human. Steps still open (the input node that
        interrupted) end here; the resumed node runs again as a new step."""
        out = []
        for key in list(self._open):
            step = self._open.pop(key)
            self._open_by_node[step.node].remove(key)
            out += self._ended(step, schema.step_end(
                self._at(), step.id, step.kind, step.node, step.name,
                self._duration_ms(step), interrupted=True,
                **({"outcome": schema.OUTCOME_EMPTY} if step.kind == schema.KIND_LLM else {}),
                **({"calls": []} if step.kind == schema.KIND_TOOLS else {}),
                **({"counts": {"core": 0, "recalled": 0}} if step.kind == schema.KIND_MEMORY else {}),
            ))
        if self._paused_at is None:
            self._paused_at = self._clock()
        return out

    def hold(self) -> None:
        """The run waits on a Coding agent step's Mac app. Unlike a pause, its step
        stays open (the runner's events go into it) and its time counts; the
        resumed node continues that step instead of starting a new one."""
        self._held = {step.node: key for key, step in self._open.items() if step.kind == schema.KIND_CODING}

    def resume(self) -> None:
        if self._paused_at is not None:
            self._paused_total += self._clock() - self._paused_at
            self._paused_at = None

    def cite(self, indices) -> None:
        """The source indices the turn's final answer cites; carried on
        turn.end so clients never have to guess from interim source lists."""
        self._cited = sorted({int(i) for i in indices})

    def fail(self, error: dict) -> list[dict]:
        """The turn failed with `error`, its message fields (graph.messages.payload):
        steps still open end here, carrying them (schema.error_fields)."""
        out = []
        for key in list(self._open):
            step = self._open.pop(key)
            self._open_by_node[step.node].remove(key)
            out += self._ended(step, schema.step_end(
                self._at(), step.id, step.kind, step.node, step.name,
                self._duration_ms(step), **schema.error_fields(error),
                **({"outcome": schema.OUTCOME_EMPTY} if step.kind == schema.KIND_LLM else {}),
                **({"calls": []} if step.kind == schema.KIND_TOOLS else {}),
                **({"counts": {"core": 0, "recalled": 0}} if step.kind == schema.KIND_MEMORY else {}),
            ))
        return out

    def finish(self, outcome: str = schema.TURN_COMPLETED) -> list[dict]:
        if self._finished:
            return []
        self._finished = True
        out = self.begin()
        at = self._at()
        out.append(schema.turn_end(at, at, outcome, cited=self._cited))
        return out

    # ----- events ------------------------------------------------------------

    def observe(self, event: dict) -> list[dict]:
        out = self.begin()
        meta = event.get("metadata") or {}
        # A For each branch or a Loop pass runs its steps as a graph inside
        # the step; those show (a subagent's don't).
        if self._finished or (_is_nested(event) and not (meta.get("for_each") or meta.get("loop"))):
            return out
        event_type = event.get("event", "")
        node = meta.get("langgraph_node", "")
        if not node:
            return out
        parents = event.get("parent_ids") or []
        if event.get("name") == node and event_type == "on_chain_end":
            self._wrote(node, (event.get("data") or {}).get("output"))
        if event.get("name") == node and event_type == "on_chain_start":
            started = self._start(node, event.get("run_id"), self._branch_fields(node, meta))
            if started:
                out.append(started)
        elif event.get("name") == node and event_type == "on_chain_end" and self._types.get(node) == route_step.ROUTE:
            out.append(self._routed(node, (event.get("data") or {}).get("output"), self._branch_fields(node, meta)))
        elif event.get("name") == node and event_type == "on_chain_end":
            out += self._end(node, event.get("run_id"), (event.get("data") or {}).get("output"),
                             self._branch_fields(node, meta))
        elif event_type == "on_chat_model_start":
            prompt = self._model_call(node, ((event.get("data") or {}).get("input") or {}).get("messages"), parents)
            if prompt:
                out.append(prompt)
        elif event_type == "on_chat_model_stream":
            chunk = (event.get("data") or {}).get("chunk")
            answer = self._replies.feed(event.get("run_id"), chunk)
            progress = self._first_token(node, chunk, parents)
            if progress:
                out.append(progress)
            calling = self._first_call(node, chunk, parents)
            if calling:
                out.append(calling)
            writing = self._writing(node, answer, parents)
            if writing:
                out.append(writing)
            text = self._text(node, answer, parents)
            if text:
                out.append(text)
        elif event_type == "on_chat_model_end":
            self._replies.end(event.get("run_id"))
        elif event_type == "on_custom_event" and event.get("name") == schema.CALL_FINISHED_EVENT:
            call = self._call_finished(node, event.get("data"), parents)
            if call:
                out.append(call)
        elif event_type == "on_custom_event" and event.get("name") == schema.BRANCH_FINISHED_EVENT:
            data = event.get("data")
            if isinstance(data, dict):
                out.append(schema.step_branch(self._at(), node, self._names.get(node) or node, **data))
        elif event_type == "on_custom_event" and event.get("name") == schema.BRANCH_SOURCES_EVENT:
            data = event.get("data")
            if isinstance(data, dict):
                out.append(schema.step_sources(self._at(), node, self._names.get(node) or node, **data))
        return out

    def _branch_fields(self, node: str, meta: dict) -> dict:
        if meta.get("for_each"):
            return {"forEach": meta["for_each"], "branch": meta.get("for_each_branch"),
                    "label": meta.get("for_each_label")}
        if meta.get("loop"):
            return {"loop": meta["loop"], "pass": meta.get("loop_pass"), "passes": meta.get("loop_cap")}
        return self._branches.get(node, {})

    def _is_flow(self, node: str) -> bool:
        """A Parallel, For each, Loop or Route step, or a join: structure, not a step people see."""
        return bool(self._types) and (node not in self._types or self._types[node] in _FLOW_TYPES)

    def _routed(self, node: str, output, extra: dict) -> dict:
        """The path a finished Route step chose (graph.route) and where it goes."""
        scratch = (output.get("scratch") if isinstance(output, dict) else None) or {}
        path = scratch.get(route_step.result_key(node)) or route_step.DEFAULT
        target = route_step.target((self._routes.get(node) or {}).get("routes") or {}, path)
        to = "End" if target == "__end__" else target
        to_name = (to if to == "End" else self._names.get(to) or to) if to else None
        return schema.step_route(self._at(), node, self._names.get(node) or node, path, to, to_name=to_name,
                                 **(extra or {}))

    def _start(self, node: str, run_id: Optional[str], extra: Optional[dict] = None) -> Optional[dict]:
        if self._is_flow(node):
            return None
        held = self._held.pop(node, None)
        if held is not None and held in self._open:
            step = self._open.pop(held)
            self._open_by_node[node].remove(held)
            key = run_id or step.id
            self._open[key] = step
            self._open_by_node[node].append(key)
            return None
        n = self._occurrences.get(node, 0) + 1
        self._occurrences[node] = n
        node_type = self._types.get(node, node)
        kind = kind_of(node_type)
        name = self._names.get(node) or node_type or node
        extra = extra or {}
        step = _Step(f"{node}:{n}", kind, node, name, self._elapsed(), _place_key(node, extra), dict(self._writers))
        key = run_id or step.id
        self._open[key] = step
        self._open_by_node.setdefault(node, []).append(key)
        config = self._configs.get(node) or {}
        about: dict = {}
        if node in self._types:
            about["node_type"] = self._types[node]
        if kind == schema.KIND_LLM:
            fields = output_fields(config.get("output"))
            if fields:
                about["fields"] = fields
        if config.get("output_key"):
            about["saves"] = config["output_key"]
        if kind == schema.KIND_CODING:
            about.update({key: config[key] for key in ("agent", "workspace", "model")
                          if isinstance(config.get(key), str) and config[key]})
        return schema.step_start(self._at(), step.id, kind, node, name, **about, **extra)

    def _wrote(self, node: str, output) -> None:
        """Notes `node` as the writer of every value its output holds. A For
        each or Loop step's own writes go to its first inner step, the one
        people see, unless one of its inner steps wrote the key itself."""
        keys = written_keys(output)
        if kind_of(self._types.get(node, "")) == schema.KIND_MEMORY and isinstance(output, dict):
            self._memories_block = output.get("memories_block") or self._memories_block
            if output.get("core_memories_block") is not None or output.get("recalled_memories_block") is not None:
                self._core_memories_block = output.get("core_memories_block") or ""
        if not self._is_flow(node):
            self._writers.update(dict.fromkeys(keys, node))
            return
        inner = [s for s in (self._configs.get(node) or {}).get("steps") or [] if s]
        if not inner:
            return
        for key in keys:
            if self._writers.get(key) not in inner:
                self._writers[key] = inner[0]

    def _source(self, key: str, step: _Step) -> Optional[dict]:
        """Where a placeholder's value came from (a step.prompt input), or None."""
        head = key.split(".")[0]
        if head in _UNSOURCED_KEYS:
            return None
        if head == "item" and step.node in self._in_for_each:
            return {"key": key, "from": "item"}
        if head in _COMPUTED_FROM:
            writer = next((step.writers[k] for k in _COMPUTED_FROM[head] if k in step.writers), None)
        else:
            writer = step.writers.get(head)
        if writer:
            return {"key": key, "from": "step", "node": writer,
                    "name": self._names.get(writer) or self._types.get(writer) or writer}
        if head in _QUESTION_KEYS:
            return {"key": key, "from": "question"}
        return None

    def _inputs(self, step: _Step, system: str, recalled: bool = False) -> list:
        template = (self._configs.get(step.node) or {}).get("input_template") or "{original_query}"
        found = [self._source(key, step) for key in _PLACEHOLDER_RE.findall(template)]
        core = self._memories_block if self._core_memories_block is None else self._core_memories_block
        if recalled or (core and core in system):
            found.append({"key": "memories", "from": "memory"})
        out, seen = [], set()
        for entry in found:
            if entry and (entry["from"], entry.get("node")) not in seen:
                seen.add((entry["from"], entry.get("node")))
                out.append(entry)
        return out

    def _model_call(self, node: str, messages, parents: Optional[list] = None) -> Optional[dict]:
        """Keeps what an llm step's model call sent, for its step.detail, and
        sends its step.prompt on the step's first call (a tool loop's
        compaction summary doesn't count) when the prompt differs from the
        last one this node sent in the same place (_place_key)."""
        step = self._latest_open(node, parents)
        if step is None or step.kind != schema.KIND_LLM:
            return None
        call = model_call(messages)
        step.calls.append(call)
        if call["compaction"] or any(not c["compaction"] for c in step.calls[:-1]):
            return None
        if self._last_prompt.get(step.place) == call["prompt"]:
            return None
        self._last_prompt[step.place] = call["prompt"]
        step.prompted = True
        return schema.step_prompt(self._at(), step.id, call["prompt"][:schema.PROMPT_EXCERPT_CHARS],
                                  len(call["prompt"]), self._inputs(step, call["system"], call["recalled"]),
                                  call["history"])

    def _pop(self, node: str, run_id: Optional[str]) -> Optional[_Step]:
        keys = self._open_by_node.get(node) or []
        key = run_id if run_id in self._open else (keys[-1] if keys else None)
        if key is None:
            return None
        keys.remove(key)
        return self._open.pop(key)

    def _latest_open(self, node: str, parents: Optional[list] = None) -> Optional[_Step]:
        """The open step an event belongs to: the one among its ancestors when
        the node has several open at once (For each branches), else the latest."""
        keys = self._open_by_node.get(node) or []
        mine = [k for k in keys if k in (parents or ())]
        key = mine[-1] if mine else (keys[-1] if keys else None)
        return self._open[key] if key else None

    def _duration_ms(self, step: _Step) -> int:
        return int(round(max(0.0, self._elapsed() - step.started) * 1000))

    def _first_token(self, node: str, chunk, parents: Optional[list] = None) -> Optional[dict]:
        if node not in self._streaming or self._structured or not chunk_text(chunk):
            return None
        step = self._latest_open(node, parents)
        if step is None or step.first_token_ms is not None:
            return None
        step.first_token_ms = self._duration_ms(step)
        return schema.step_progress(self._at(), step.id, step.first_token_ms)

    def _first_call(self, node: str, chunk, parents: Optional[list] = None) -> Optional[dict]:
        if node not in self._streaming or self._structured or not chunk_calls_tool(chunk):
            return None
        step = self._latest_open(node, parents)
        if step is None or step.calling:
            return None
        step.calling = True
        return schema.step_calling(self._at(), step.id)

    def _writing(self, node: str, text: str, parents: Optional[list] = None) -> Optional[dict]:
        """step.writing once the answer text a step streams is longer than a
        tool-call preamble. A phased reply's commentary never counts."""
        if node not in self._streaming or self._structured:
            return None
        step = self._latest_open(node, parents)
        if step is None or step.calling or step.writing:
            return None
        step.text_chars += len(text)
        if step.text_chars <= schema.PREAMBLE_MAX_CHARS:
            return None
        step.writing = True
        return schema.step_writing(self._at(), step.id)

    def _text(self, node: str, text: str, parents: Optional[list] = None) -> Optional[dict]:
        """A snapshot of the answer a running llm step has written, for a step
        whose text doesn't stream to the message; at most one per _TEXT_INTERVAL_S."""
        if node in self._streaming and not self._structured:
            return None
        step = self._latest_open(node, parents)
        if not text or step is None or step.kind != schema.KIND_LLM:
            return None
        step.draft_chars += len(text)
        if len(step.draft) < schema.TEXT_EXCERPT_CHARS:
            step.draft = (step.draft + text)[:schema.TEXT_EXCERPT_CHARS]
        now = self._elapsed()
        if step.draft_full or (step.draft_at is not None and now - step.draft_at < _TEXT_INTERVAL_S):
            return None
        step.draft_at = now
        step.draft_full = len(step.draft) >= schema.TEXT_EXCERPT_CHARS
        return schema.step_text(self._at(), step.id, step.draft, step.draft_chars)

    def _call_finished(self, node: str, facts, parents: Optional[list] = None) -> Optional[dict]:
        step = self._latest_open(node, parents)
        if step is None or step.kind != schema.KIND_TOOLS or not isinstance(facts, dict):
            return None
        call = {k: facts[k] for k in _LIVE_CALL_KEYS if facts.get(k) is not None}
        if "name" not in call or call.get("mode") not in schema.CALL_MODES:
            return None
        return schema.step_call(self._at(), step.id, call)

    def _end(self, node: str, run_id: Optional[str], output, extra: Optional[dict] = None) -> list[dict]:
        step = self._pop(node, run_id)
        if step is None:
            return []
        output = output if isinstance(output, dict) else {}
        payload = {
            schema.KIND_MEMORY: _memory_payload,
            schema.KIND_TOOLS: _tools_payload,
            schema.KIND_INPUT: lambda o: {},
            schema.KIND_CODING: _coding_payload,
            schema.KIND_APPROVAL: _approval_payload,
        }.get(step.kind)
        if payload is not None:
            fields = payload(output)
        else:
            fields = _llm_payload(output, structured=self._structured,
                                  answer_streams=step.node in self._streaming,
                                  test_run=self._test_run)
            if step.first_token_ms is not None:
                fields["first_token_ms"] = step.first_token_ms
        if step.node in self._routes:
            taken = _route_taken(self._routes[step.node], output, self._names)
            if taken:
                fields["route"] = taken
        fields.update(extra or {})
        return self._ended(step, schema.step_end(self._at(), step.id, step.kind, step.node, step.name,
                                                 self._duration_ms(step), **fields), output)

    def _ended(self, step: _Step, end: dict, output: Optional[dict] = None) -> list[dict]:
        """A step's step.end and, for an llm step, its step.detail. The prompt
        excerpt leaves the end of a step whose step.prompt carried it."""
        if step.kind != schema.KIND_LLM:
            return [end]
        developer = end.get("developer")
        if step.prompted and isinstance(developer, dict):
            developer.pop("prompt_excerpt", None)
            if not developer:
                del end["developer"]
        detail = self._detail(step, end, output or {})
        return [end, detail] if detail else [end]

    def _detail(self, step: _Step, end: dict, output: dict) -> Optional[dict]:
        """The step.detail of an ended llm step: the system message and prompt
        of its main model call, when they changed since the last one of this
        node in its place, and its whole output where its end would carry a
        response excerpt."""
        traced = _last_trace(output)
        lead = str(traced.get("prompt") or "")
        call = (next((c for c in step.calls if lead and c["prompt"].startswith(lead)), None)
                or next((c for c in step.calls if not c["compaction"]), None)
                or (step.calls[-1] if step.calls else None))
        texts: dict = {}
        if call:
            last = self._last_detail.get(step.place) or {}
            for name in ("system", "prompt"):
                if call[name] and call[name] != last.get(name):
                    texts[name] = call[name]
            self._last_detail[step.place] = {"system": call["system"], "prompt": call["prompt"]}
        outcome = end.get("outcome")
        if outcome in (schema.OUTCOME_OUTPUT, schema.OUTCOME_EMPTY) or (
                outcome == schema.OUTCOME_ANSWER and step.node not in self._streaming):
            traced_response = str(traced.get("response") or "")
            response = _whole_output(output, outcome, traced_response) or traced_response
            if response:
                texts["response"] = response
        if not texts:
            return None
        fields: dict = {}
        for name, text in texts.items():
            fields[name] = text[:_DETAIL_LIMITS[name]]
            if len(text) > _DETAIL_LIMITS[name]:
                fields[f"{name}_chars"] = len(text)
        return schema.step_detail(self._at(), step.id, **fields)


_LIVE_CALL_KEYS = ("id", "step", "seq", "name", "mode", "duration_ms", "result_count", "error", "asked")
# What a failed step's trace entry carries next to its `error` (schema.error_fields).
_ERROR_DETAIL_KEYS = ("error_code", "error_params", "error_detail")


def _last_trace(output: dict) -> dict:
    trace = output.get("trace") or []
    return trace[-1] if trace and isinstance(trace[-1], dict) else {}


_APPROVAL_OUTCOMES = {"approve": "approved", "changes": "changes", "reject": "rejected", "no_reply": "no_reply"}


def _approval_payload(output: dict) -> dict:
    """An Approval step's end: the person's decision, the round, what was asked
    and shown, and the note they sent with Ask for changes."""
    decided = ((output.get("scratch") or {}).get("approval")) or {}
    fields = {
        "outcome": _APPROVAL_OUTCOMES.get(decided.get("decision"), "rejected"),
        "round": decided.get("round") or 1,
        "maxRounds": decided.get("max_rounds") or 1,
        "question": decided.get("question") or "",
        "shown": decided.get("shown") or "",
    }
    if decided.get("note"):
        fields["note"] = decided["note"]
    if decided.get("sent_back"):
        fields["sent_back"] = decided["sent_back"]
    return fields


def _memory_payload(output: dict) -> dict:
    block = output.get("memories_block") or ""
    lines = [line[2:] for line in block.splitlines() if line.startswith("- ")]
    stats = (output.get("scratch") or {}).get("memory_stats")
    if isinstance(stats, dict):
        core = int(stats.get("core") or 0)
        recalled = int(stats.get("recalled") or 0)
        # The block renders core lines first, then recalled ones.
        memories = {"core": lines[:core], "recalled": lines[core:core + recalled]}
    else:
        core, recalled = len(lines), 0
        memories = {"core": lines, "recalled": []}
    return {"counts": {"core": core, "recalled": recalled}, "memories": memories}


def _coding_payload(output: dict) -> dict:
    """What a Coding agent step's CLI did (graph.nodes.coding_agent): its agent,
    exit status, files changed, usage and an excerpt of its final answer."""
    coding = (output.get("scratch") or {}).get("coding")
    return dict(coding) if isinstance(coding, dict) else {}


def _tools_payload(output: dict) -> dict:
    entry = _last_trace(output)
    fields: dict = {"calls": list(entry.get("calls") or [])}
    if isinstance(entry.get("budget"), dict):
        fields["budget"] = entry["budget"]
    if entry.get("todos") is not None:
        fields["todos"] = entry["todos"]
    return fields


def _summary(output: dict) -> Optional[str]:
    intent = output.get("query_intent")
    if intent:
        needs = "yes" if output.get("needs_rewrite") else "no"
        return f"Intent: {intent} (needs rewrite: {needs})"
    if output.get("rewritten_query"):
        return f"Rewrote the query to: {output['rewritten_query']}"
    ranked = output.get("ranked_results")
    if isinstance(ranked, list):
        return f"Kept the {len(ranked)} most relevant result(s)"
    return None


def _whole_output(output: dict, outcome: str, traced: str) -> str:
    """What a step wrote to the run, uncut, in the form its trace entry holds
    the start of: its text, or its values as JSON."""
    if outcome == schema.OUTCOME_ANSWER:
        return str(output.get("generated_response") or "")
    values = {k: v for k, v in output.items() if k not in _RUN_KEYS}
    values.update({k: v for k, v in (output.get("scratch") or {}).items() if k not in _RUN_SCRATCH_KEYS})
    if len(values) == 1:
        (only,) = values.values()
        # A text step saved under its own name traces the text, not JSON.
        if isinstance(only, str) and not traced.startswith("{"):
            return only
    return json.dumps(values, ensure_ascii=False, default=str) if values else ""


def _llm_payload(output: dict, structured: bool, answer_streams: bool = True,
                 test_run: bool = False) -> dict:
    fields: dict = {}
    tool_calls = output.get("tool_calls") or []
    response = output.get("generated_response")
    text = response.strip() if isinstance(response, str) else ""
    if tool_calls:
        fields["outcome"] = schema.OUTCOME_TOOL_CALLS
        fields["tool_calls"] = [
            {"id": c.get("id", ""), "name": c.get("name", ""), "args": c.get("args") or {}}
            for c in tool_calls if isinstance(c, dict)
        ]
        if text:
            fields["reasoning"] = text
    elif response:
        fields["outcome"] = schema.OUTCOME_STRUCTURED if structured else schema.OUTCOME_ANSWER
    elif any(v not in (None, "", [], {}) for k, v in output.items() if k not in ("trace", "usage")):
        fields["outcome"] = schema.OUTCOME_OUTPUT
        summary = _summary(output)
        if summary:
            fields["summary"] = summary
    else:
        fields["outcome"] = schema.OUTCOME_EMPTY

    entry = _last_trace(output)
    if entry.get("error"):
        fields["error"] = entry["error"]
        fields.update({k: entry[k] for k in _ERROR_DETAIL_KEYS if entry.get(k)})
    if entry.get("audit"):
        fields["audit"] = entry["audit"]
    if entry.get("round") is not None:
        fields["round"] = entry["round"]
        fields["maxRounds"] = entry.get("max_rounds")
    developer = {}
    if entry.get("prompt"):
        developer["prompt_excerpt"] = str(entry["prompt"])[:_DEVELOPER_TEXT_LIMIT]
    # A streamed answer is the message text and a tool round's text is its
    # `reasoning`; only other outputs, and the text of a step that doesn't
    # stream (a step before the last), are worth their size here.
    limit = _TEST_RUN_TEXT_LIMIT if test_run else _DEVELOPER_TEXT_LIMIT
    traced = str(entry.get("response") or "")
    response = (test_run and _whole_output(output, fields["outcome"], traced)) or traced
    if response and (fields["outcome"] in (schema.OUTCOME_OUTPUT, schema.OUTCOME_EMPTY)
                     or (fields["outcome"] == schema.OUTCOME_ANSWER and not answer_streams)):
        developer["response_excerpt"] = response[:limit]
        if len(response) > limit:
            developer["response_chars"] = len(response)
    if developer:
        fields["developer"] = developer
    return fields
