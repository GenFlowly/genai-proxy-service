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
import time
from typing import Callable, Optional

from activity import schema
from graph import route as route_step

# Bounds each developer excerpt; the persisted log shares a 400 KB DynamoDB item.
_DEVELOPER_TEXT_LIMIT = 1500
# A test run's log is never stored, so the editor gets each step's whole output.
_TEST_RUN_TEXT_LIMIT = 50_000
# What a step writes about its run rather than as its output.
_RUN_KEYS = frozenset({"trace", "usage", "rounds", "tool_step", "tool_calls", "error", "scratch"})
_RUN_SCRATCH_KEYS = frozenset({"compaction"})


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


def kind_of(node_type: str) -> str:
    key = (node_type or "").upper()
    if key == "MEMORY":
        return schema.KIND_MEMORY
    if key == "TOOL_EXECUTOR":
        return schema.KIND_TOOLS
    if key == "HUMAN_INPUT":
        return schema.KIND_INPUT
    return schema.KIND_LLM


def _is_nested(event: dict) -> bool:
    """True for events from a graph invoked inside one of this graph's nodes
    (a subagent): LangGraph joins nested checkpoint namespaces with '|'."""
    return "|" in ((event.get("metadata") or {}).get("langgraph_checkpoint_ns") or "")


class _Step:
    __slots__ = ("id", "kind", "node", "name", "started", "first_token_ms", "calling", "text_chars", "writing")

    def __init__(self, step_id: str, kind: str, node: str, name: str, started: float):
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


# Set on a step's run config: where its route by value can go.
ROUTE_OUT_KEY = "route_out"


def value_routes(graph_record: dict) -> dict:
    """step -> {key, type, routes} for every route by value (bool,
    list_empty or value) and every Route step's rules edge (key "") in the
    graph's edges; tool loops aren't routes."""
    raw = (graph_record or {}).get("edges") or "{}"
    try:
        edges = json.loads(raw) if isinstance(raw, str) else raw
    except ValueError:
        return {}
    out = {}
    for edge in (edges or {}).get("conditional_edges") or []:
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
    ):
        self._types = node_type_map or {}
        # step id -> {key, type, routes} for a step that routes by a value or a Route step
        self._routes = routes or {}
        # step id -> {"parallel": id, "branch": n} for steps inside a Parallel step
        self._branches = branches or {}
        self._names = node_name_map or {}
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
        return [schema.turn_start(0)]

    def pause(self) -> list[dict]:
        """The run waits on a human. Steps still open (the input node that
        interrupted) end here; the resumed node runs again as a new step."""
        out = []
        for key in list(self._open):
            step = self._open.pop(key)
            self._open_by_node[step.node].remove(key)
            out.append(schema.step_end(
                self._at(), step.id, step.kind, step.node, step.name,
                self._duration_ms(step), interrupted=True,
                **({"outcome": schema.OUTCOME_EMPTY} if step.kind == schema.KIND_LLM else {}),
                **({"calls": []} if step.kind == schema.KIND_TOOLS else {}),
                **({"counts": {"core": 0, "recalled": 0}} if step.kind == schema.KIND_MEMORY else {}),
            ))
        if self._paused_at is None:
            self._paused_at = self._clock()
        return out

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
            out.append(schema.step_end(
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
        if event.get("name") == node and event_type == "on_chain_start":
            started = self._start(node, event.get("run_id"), self._branch_fields(node, meta))
            if started:
                out.append(started)
        elif event.get("name") == node and event_type == "on_chain_end" and self._types.get(node) == route_step.ROUTE:
            out.append(self._routed(node, (event.get("data") or {}).get("output"), self._branch_fields(node, meta)))
        elif event.get("name") == node and event_type == "on_chain_end":
            ended = self._end(node, event.get("run_id"), (event.get("data") or {}).get("output"),
                              self._branch_fields(node, meta))
            if ended:
                out.append(ended)
        elif event_type == "on_chat_model_stream":
            chunk = (event.get("data") or {}).get("chunk")
            progress = self._first_token(node, chunk, parents)
            if progress:
                out.append(progress)
            calling = self._first_call(node, chunk, parents)
            if calling:
                out.append(calling)
            writing = self._writing(node, chunk, parents)
            if writing:
                out.append(writing)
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
        return bool(self._types) and (
            node not in self._types or self._types[node] in ("PARALLEL", "FOR_EACH", "LOOP", route_step.ROUTE))

    def _routed(self, node: str, output, extra: dict) -> dict:
        """The path a finished Route step chose (graph.route) and where it goes."""
        scratch = (output.get("scratch") if isinstance(output, dict) else None) or {}
        path = scratch.get(route_step.result_key(node)) or route_step.DEFAULT
        target = route_step.target((self._routes.get(node) or {}).get("routes") or {}, path)
        to = "End" if target == "__end__" else target
        return schema.step_route(self._at(), node, self._names.get(node) or node, path, to, **(extra or {}))

    def _start(self, node: str, run_id: Optional[str], extra: Optional[dict] = None) -> Optional[dict]:
        if self._is_flow(node):
            return None
        n = self._occurrences.get(node, 0) + 1
        self._occurrences[node] = n
        node_type = self._types.get(node, node)
        kind = kind_of(node_type)
        name = self._names.get(node) or node_type or node
        step = _Step(f"{node}:{n}", kind, node, name, self._elapsed())
        key = run_id or step.id
        self._open[key] = step
        self._open_by_node.setdefault(node, []).append(key)
        return schema.step_start(self._at(), step.id, kind, node, name, **(extra or {}))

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

    def _writing(self, node: str, chunk, parents: Optional[list] = None) -> Optional[dict]:
        if node not in self._streaming or self._structured:
            return None
        step = self._latest_open(node, parents)
        if step is None or step.calling or step.writing:
            return None
        step.text_chars += len(chunk_text(chunk))
        if step.text_chars <= schema.PREAMBLE_MAX_CHARS:
            return None
        step.writing = True
        return schema.step_writing(self._at(), step.id)

    def _call_finished(self, node: str, facts, parents: Optional[list] = None) -> Optional[dict]:
        step = self._latest_open(node, parents)
        if step is None or step.kind != schema.KIND_TOOLS or not isinstance(facts, dict):
            return None
        call = {k: facts[k] for k in _LIVE_CALL_KEYS if facts.get(k) is not None}
        if "name" not in call or call.get("mode") not in schema.CALL_MODES:
            return None
        return schema.step_call(self._at(), step.id, call)

    def _end(self, node: str, run_id: Optional[str], output, extra: Optional[dict] = None) -> Optional[dict]:
        step = self._pop(node, run_id)
        if step is None:
            return None
        output = output if isinstance(output, dict) else {}
        payload = {
            schema.KIND_MEMORY: _memory_payload,
            schema.KIND_TOOLS: _tools_payload,
            schema.KIND_INPUT: lambda o: {},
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
        return schema.step_end(self._at(), step.id, step.kind, step.node, step.name,
                               self._duration_ms(step), **fields)


_LIVE_CALL_KEYS = ("id", "step", "seq", "name", "mode", "duration_ms", "result_count", "error")
# What a failed step's trace entry carries next to its `error` (schema.error_fields).
_ERROR_DETAIL_KEYS = ("error_code", "error_params", "error_detail")


def _last_trace(output: dict) -> dict:
    trace = output.get("trace") or []
    return trace[-1] if trace and isinstance(trace[-1], dict) else {}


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
