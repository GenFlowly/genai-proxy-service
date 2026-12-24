"""Wire contract v2 of the activity log.

Every event is a flat JSON object `{"v": 2, "at": <ms since the turn started,
or None for history converted from the old format>, "type": <TYPE>, ...}`.
The retrieval server streams each one as `{"activity": <event>}`, the proxy
relays it as the `ac` frame and persists the turn's events, in stream order, as
`Message.activityJson`. Clients order events by array position, never by `at`.

The golden logs under tests/fixtures/activity/ are the executable form of this
contract; the component library and the iOS app test against copies of them.
A breaking change bumps ACTIVITY_VERSION and regenerates those files.
"""
from typing import Any, Optional

ACTIVITY_VERSION = 2

TURN_START = "turn.start"
STEP_START = "step.start"
STEP_PROGRESS = "step.progress"
STEP_CALLING = "step.calling"
STEP_WRITING = "step.writing"
STEP_CALL = "step.call"
STEP_END = "step.end"
STEP_BRANCH = "step.branch"
STEP_SOURCES = "step.sources"
STEP_ROUTE = "step.route"
STEP_PROMPT = "step.prompt"
STEP_TEXT = "step.text"
STEP_DETAIL = "step.detail"
STEP_CODING = "step.coding"
TURN_END = "turn.end"
EVENT_TYPES = (TURN_START, STEP_START, STEP_PROGRESS, STEP_CALLING, STEP_WRITING, STEP_CALL, STEP_END, STEP_BRANCH,
               STEP_ROUTE, STEP_PROMPT, STEP_TEXT, STEP_DETAIL, STEP_CODING, TURN_END)

# Where a step.prompt input's value came from: the person's question, the
# For each item, an earlier step (with its `node` and `name`), or the turn's
# memories.
INPUT_SOURCES = ("question", "item", "step", "memory")

# Bounds a step.prompt's and a step.text's text; the persisted log shares a
# 400 KB DynamoDB item.
PROMPT_EXCERPT_CHARS = 1500
TEXT_EXCERPT_CHARS = 1500

# Bounds each text of a coding agent's event in a step.coding; the audit
# record keeps every event whole.
CODING_EVENT_TEXT_CHARS = 2000
CODING_EVENT_FIELDS = ("seq", "at", "type", "text", "command", "exitCode", "durationMs", "path", "tool", "status", "phase", "answer")

# More text than a tool-call preamble ("Let me look that up…") runs to: one or
# two sentences, 99-174 characters across the dev account's recorded rounds.
PREAMBLE_MAX_CHARS = 240

KIND_MEMORY = "memory"
KIND_LLM = "llm"
KIND_TOOLS = "tools"
KIND_INPUT = "input"
KIND_CODING = "coding"
KIND_APPROVAL = "approval"
STEP_KINDS = (KIND_MEMORY, KIND_LLM, KIND_TOOLS, KIND_INPUT, KIND_CODING, KIND_APPROVAL)

# How an Approval step ended (graph.nodes.approval.OUTCOMES). Its step.end also
# carries round, maxRounds (as an llm step does), question, shown and, after Ask
# for changes, note and sent_back (the name of the step that rewrites).
# While it waits the run pauses, and the step ends `interrupted` with none of these.
APPROVAL_OUTCOMES = ("approved", "changes", "rejected", "no_reply")

# Why an llm step ended. tool_calls: the model asked for tools (a planning or
# reasoning round). answer / structured: it produced the turn's reply. output:
# a non-generator node wrote state for later nodes. empty: nothing at all
# (a refusal or a safety block returns no content and no error).
OUTCOME_TOOL_CALLS = "tool_calls"
OUTCOME_ANSWER = "answer"
OUTCOME_STRUCTURED = "structured"
OUTCOME_OUTPUT = "output"
OUTCOME_EMPTY = "empty"
LLM_OUTCOMES = (OUTCOME_TOOL_CALLS, OUTCOME_ANSWER, OUTCOME_STRUCTURED, OUTCOME_OUTPUT, OUTCOME_EMPTY)

# How the tool executor treated one call under the per-turn web-search budget:
# run as issued, run with a consolidation note, skipped (refine guidance
# returned instead of results), or denied past the hard cap.
CALL_MODES = ("run", "note", "skip", "exhausted")

TURN_COMPLETED = "completed"
TURN_ERROR = "error"
TURN_OUTCOMES = (TURN_COMPLETED, TURN_ERROR)

# Name of the LangGraph custom event a node dispatches when one tool call
# finishes, ahead of the step's end (see activity.report_call).
CALL_FINISHED_EVENT = "activity.call"
# ... and the one a For each step dispatches when one of its branches finishes.
BRANCH_FINISHED_EVENT = "activity.branch"
# ... and, once every branch is done, for each branch whose sources it renumbered.
BRANCH_SOURCES_EVENT = "activity.branch_sources"


def _event(type_: str, at: Optional[int], **fields: Any) -> dict:
    event = {"v": ACTIVITY_VERSION, "at": at, "type": type_}
    event.update({k: v for k, v in fields.items() if v is not None})
    return event


def turn_start(at: Optional[int] = 0, steps: Optional[list] = None) -> dict:
    """`steps`: the steps the agent can run, [{node, name, kind}] in the order
    its graph reaches them, so a live panel shows those still to come; absent
    when the graph isn't known."""
    return _event(TURN_START, at, steps=steps)


def step_start(at: Optional[int], step_id: str, kind: str, node: str, name: str, **extra: Any) -> dict:
    """`extra`: `node_type`, the node's type as stored (the agent maker's
    colour for it); for an llm step with an output contract, `fields`, the
    contract as [{key, label, type, choices?, fields?}]; `saves`, the node's
    output_key when set; for a coding step, its `agent`, `workspace` and
    `model` when set; and the branch fields of a step inside a Parallel,
    For each or Loop step."""
    return _event(STEP_START, at, id=step_id, kind=kind, node=node, name=name, **extra)


def step_prompt(at: Optional[int], step_id: str, prompt: str, chars: int, inputs: list, history: int) -> dict:
    """An llm step's model call started with this prompt: the start of its
    last human message (the rendered input template), `chars` its full
    length, `inputs` where each of its template's values came from
    ([{key, from: INPUT_SOURCES, node?, name?}], one per source) and
    `history` the number of conversation messages sent before it. Sent once
    per step, and not again while a node's prompt stays the same (a tool
    loop's later rounds); the step's end then carries no prompt excerpt.
    The proxy drops `prompt` and `chars` for viewers who aren't the author."""
    return _event(STEP_PROMPT, at, id=step_id, prompt=prompt, chars=chars, inputs=inputs, history=history)


def step_text(at: Optional[int], step_id: str, text: str, chars: int) -> dict:
    """What a running llm step whose text doesn't stream to the message has
    written so far: its first TEXT_EXCERPT_CHARS and `chars`, the length so
    far. Throttled snapshots, live only: never persisted."""
    return _event(STEP_TEXT, at, id=step_id, text=text, chars=chars)


def step_detail(at: Optional[int], step_id: str, **texts: Any) -> dict:
    """An ended llm step's whole texts, for its author's later inspection:
    `system` (the system message), `prompt` (the last human message) and
    `response` (its output), each cut to a cap with `<name>_chars` giving the
    full length when cut. `system` and `prompt` only when they changed since
    the node's previous step. Internal: the proxy stores it apart from the
    activity log and never relays it to clients."""
    return _event(STEP_DETAIL, at, id=step_id, **texts)


def step_coding(at: Optional[int], step_id: str, node: str, events: list) -> dict:
    """A batch of what a Coding agent step's CLI did on the Mac, live, while the
    step stays open: each event cut to its known fields, texts to a cap."""
    return _event(STEP_CODING, at, id=step_id, node=node, events=[_coding_event(e) for e in events if isinstance(e, dict)])


def _coding_event(event: dict) -> dict:
    out = {}
    for key in CODING_EVENT_FIELDS:
        value = event.get(key)
        if isinstance(value, str) and len(value) > CODING_EVENT_TEXT_CHARS:
            out[key] = value[:CODING_EVENT_TEXT_CHARS]
            out[f"{key}_chars"] = len(value)
        elif value is not None:
            out[key] = value
    return out


def step_progress(at: Optional[int], step_id: str, first_token_ms: int) -> dict:
    """A streaming llm step wrote its first text (preamble or answer)."""
    return _event(STEP_PROGRESS, at, id=step_id, first_token_ms=first_token_ms)


def step_calling(at: Optional[int], step_id: str) -> dict:
    """A streaming llm step began writing a tool call, so any text it wrote
    before was a preamble, not the answer. Clients tell the two apart by it
    while the step is still running; its step.end says the same afterwards."""
    return _event(STEP_CALLING, at, id=step_id)


def step_writing(at: Optional[int], step_id: str) -> dict:
    """A streaming llm step has written more than PREAMBLE_MAX_CHARS of text
    and no tool call: it is writing the answer. A step.calling after it says
    the model called tools all the same."""
    return _event(STEP_WRITING, at, id=step_id)


def step_call(at: Optional[int], step_id: str, call: dict) -> dict:
    """One tool call of a running tools step finished. Carries the call's
    status facts only; its numbered sources arrive with the step's end."""
    return _event(STEP_CALL, at, id=step_id, call=call)


def step_end(at: Optional[int], step_id: str, kind: str, node: str, name: str,
             duration_ms: Optional[int], **payload: Any) -> dict:
    """A finished step. A step that routes by a value also carries
    `route`: {key, value, to} — the value its output had and the step (or
    "End") the run went on to. A failed step carries error_fields."""
    return _event(STEP_END, at, id=step_id, kind=kind, node=node, name=name,
                  duration_ms=duration_ms, **payload)


def error_fields(message: dict) -> dict:
    """A failure on a step.end or step.branch, from its message fields
    (graph.messages.payload): `error`, the English the apps fall back to;
    `error_code`, the message the apps translate; and, when it has them,
    `error_params` and `error_detail` (text the server didn't write)."""
    fields = {"error": message["error"]}
    if message.get("code"):
        fields["error_code"] = message["code"]
    if message.get("params"):
        fields["error_params"] = message["params"]
    if message.get("detail"):
        fields["error_detail"] = message["detail"]
    return fields


def step_branch(at: Optional[int], node: str, name: str, branch: int, label: str, status: str,
                duration_ms: int, error: Optional[str] = None, item: Any = None,
                error_code: Optional[str] = None, error_params: Optional[dict] = None,
                error_detail: Optional[str] = None) -> dict:
    """One finished branch of a For each step: its 1-based index, the item's
    label, "ok" or "failed", how long it ran and, when small, the item. A
    failed branch carries error_fields."""
    fields: dict = error_fields(
        {"error": error, "code": error_code, "params": error_params, "detail": error_detail}
    ) if error else {}
    if item is not None:
        fields["item"] = item
    return _event(STEP_BRANCH, at, node=node, name=name, branch=branch, label=label, status=status,
                  duration_ms=duration_ms, **fields)


def step_sources(at: Optional[int], node: str, name: str, branch: int, renumber: dict) -> dict:
    """A For each step numbered one branch's sources after the earlier
    branches' (each branch numbered its own from where the run had got to):
    `renumber` maps the indices that branch's steps reported to the run's."""
    return _event(STEP_SOURCES, at, node=node, name=name, branch=branch,
                  renumber={str(old): new for old, new in renumber.items()})


def step_route(at: Optional[int], node: str, name: str, path: str, to: Optional[str] = None,
               to_name: Optional[str] = None, **extra: Any) -> dict:
    """A Route step sent the run down `path`: the id of the first path whose
    rule held, or "__default__" (Otherwise). `to` is where that path goes, the
    next step's node id or "End", and `to_name` that step's display name (or
    "End"); both absent when the step has no rules edge. The Route step itself
    never shows as a step. `extra`: the branch fields of a Route step inside a
    Parallel, For each or Loop step."""
    return _event(STEP_ROUTE, at, node=node, name=name, path=path, to=to, to_name=to_name, **extra)


# A run notice's node: a line of the story about the run itself, no step of the agent's graph.
RUN_NOTICE_NODE = "__run__"


def run_notice(at: Optional[int], step_id: str, code: str, text: str, detail_code: str, detail: str) -> list[dict]:
    """What happened to the run itself, as one finished llm step the panels
    already show: `name` is the English of `name_code`, `summary` the English
    of `summary_code`, and the apps translate both by their code
    (serverMessages.<CODE>). Used for the Mac's pause for sleep."""
    fields = {"name_code": code, "summary_code": detail_code}
    return [step_start(at, step_id, KIND_LLM, RUN_NOTICE_NODE, text, **fields),
            step_end(at, step_id, KIND_LLM, RUN_NOTICE_NODE, text, None, outcome=OUTCOME_OUTPUT, summary=detail,
                     **fields)]


def turn_end(at: Optional[int], duration_ms: Optional[int], outcome: str,
             cited: Optional[list] = None) -> dict:
    """`cited`: the source indices the final answer cites, present when the
    turn found any sources (possibly empty)."""
    return _event(TURN_END, at, duration_ms=duration_ms, outcome=outcome, cited=cited)


_REQUIRED = {
    TURN_START: (),
    STEP_START: ("id", "kind", "node", "name"),
    STEP_PROGRESS: ("id", "first_token_ms"),
    STEP_CALLING: ("id",),
    STEP_WRITING: ("id",),
    STEP_CALL: ("id", "call"),
    STEP_END: ("id", "kind", "node", "name"),
    STEP_BRANCH: ("node", "name", "branch", "label", "status", "duration_ms"),
    STEP_SOURCES: ("node", "name", "branch", "renumber"),
    STEP_ROUTE: ("node", "name", "path"),
    STEP_PROMPT: ("id", "inputs", "history"),
    STEP_TEXT: ("id", "text", "chars"),
    STEP_DETAIL: ("id",),
    STEP_CODING: ("id", "node", "events"),
    TURN_END: ("outcome",),
}

_REQUIRED_BY_KIND = {
    KIND_MEMORY: ("counts",),
    KIND_LLM: ("outcome",),
    KIND_TOOLS: ("calls",),
    KIND_INPUT: (),
    KIND_CODING: (),
    KIND_APPROVAL: (),
}


def validate(event: Any) -> None:
    """Raise ValueError when `event` breaks the contract."""
    if not isinstance(event, dict):
        raise ValueError("an activity event is a JSON object")
    if event.get("v") != ACTIVITY_VERSION:
        raise ValueError(f"unsupported activity version {event.get('v')!r}")
    type_ = event.get("type")
    if type_ not in _REQUIRED:
        raise ValueError(f"unknown activity event type {type_!r}")
    at = event.get("at", "missing")
    if at == "missing" or not (at is None or (isinstance(at, int) and at >= 0)):
        raise ValueError(f"{type_}: 'at' must be a non-negative int or null")
    missing = [k for k in _REQUIRED[type_] if k not in event]
    if type_ in (STEP_START, STEP_END):
        kind = event.get("kind")
        if kind not in STEP_KINDS:
            raise ValueError(f"{type_}: unknown step kind {kind!r}")
        if type_ == STEP_END:
            missing += [k for k in _REQUIRED_BY_KIND[kind] if k not in event]
            if kind == KIND_LLM and event.get("outcome") not in LLM_OUTCOMES:
                raise ValueError(f"step.end: unknown llm outcome {event.get('outcome')!r}")
            if kind == KIND_APPROVAL and not event.get("interrupted") and event.get("outcome") not in APPROVAL_OUTCOMES:
                raise ValueError(f"step.end: unknown approval outcome {event.get('outcome')!r}")
            if kind == KIND_TOOLS:
                for call in event.get("calls") or []:
                    _validate_call(call, require_sources=True)
    if type_ == STEP_CALL:
        _validate_call(event.get("call"), require_sources=False)
    if type_ == STEP_PROMPT:
        for entry in event.get("inputs") or []:
            _validate_input(entry)
    if type_ == TURN_END and event.get("outcome") not in TURN_OUTCOMES:
        raise ValueError(f"turn.end: unknown outcome {event.get('outcome')!r}")
    if type_ == TURN_END and "cited" in event and not (
            isinstance(event["cited"], list) and all(isinstance(i, int) for i in event["cited"])):
        raise ValueError("turn.end: cited must be a list of source indices")
    if missing:
        raise ValueError(f"{type_}: missing {', '.join(missing)}")


def _validate_call(call: Any, require_sources: bool) -> None:
    if not isinstance(call, dict):
        raise ValueError("a tool call entry is a JSON object")
    for key in ("name", "mode"):
        if key not in call:
            raise ValueError(f"tool call: missing {key}")
    if call["mode"] not in CALL_MODES:
        raise ValueError(f"tool call: unknown mode {call['mode']!r}")
    if require_sources and not isinstance(call.get("sources"), list):
        raise ValueError("tool call: sources must be a list")


def _validate_input(entry: Any) -> None:
    if not isinstance(entry, dict) or "key" not in entry:
        raise ValueError("step.prompt: an input is a JSON object with a key")
    if entry.get("from") not in INPUT_SOURCES:
        raise ValueError(f"step.prompt: unknown input source {entry.get('from')!r}")
    if entry["from"] == "step" and not entry.get("node"):
        raise ValueError("step.prompt: a step input names its node")
