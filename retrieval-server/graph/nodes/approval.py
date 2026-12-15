"""Approval step: shows an earlier step's response and waits for the person.

An APPROVAL node's config:
  show        (str)  the earlier step whose response is shown and approved
  question    (str)  e.g. "Send this email?"; {state} placeholders render
  send_back   (str)  optional: an earlier LLM step that rewrites on Ask for changes
  max_rounds  (int)  1..5, default 3: drafts the person can see

The node pauses the run with an approval request (graph.approvals) and reads
the answer. Its one conditional edge, {"condition_type": "approval"}, routes
on the decision: "approved", "changes" (back to the Send back step, the only
backward link a graph may hold) or "not_approved" (Reject, no reply, or an
answer that isn't valid). Approve saves the shown text, unchanged, as
`approved`. Ask for changes leaves the shown text and the note for the Send
back step (llm_node appends them to its conversation), and the step's next run
comes back here as the next round, which needs its own decision.

Durable-only, like the Human check: steps inside For each, Parallel or Loop
can't pause, and the proxy refuses an Approval step there.
"""
import json
import logging

from langgraph.types import interrupt

from graph import approvals, node_types, route
from graph.nodes.llm_node import _render_template, _trace_entry

logger = logging.getLogger(__name__)

APPROVAL = "APPROVAL"
CONDITION = "approval"
APPROVED = "approved"
CHANGES = "changes"
NOT_APPROVED = "not_approved"

DEFAULT_QUESTION = "Approve this?"
DEFAULT_ROUNDS = 3
ROUNDS_LIMIT = 5

# What each decision is called in the run's log and routes.
OUTCOMES = {
    approvals.APPROVE: "approved",
    approvals.CHANGES: "changes",
    approvals.REJECT: "rejected",
    approvals.NO_REPLY: "no_reply",
}


def result_key(node_id: str) -> str:
    """Scratch key of this step's last decision: {decision, note, round}."""
    return f"approval:{node_id}"


def rounds_of(config: dict) -> int:
    try:
        rounds = int(config.get("max_rounds") or DEFAULT_ROUNDS)
    except (TypeError, ValueError):
        rounds = DEFAULT_ROUNDS
    return max(1, min(ROUNDS_LIMIT, rounds))


EMPTY_SPEC = {"name": "Approval", "show": "", "show_name": "", "show_key": "", "send_back": None,
              "send_back_name": ""}


def specs(nodes: list[dict]) -> dict[str, dict]:
    """Per Approval step: where its shown text comes from, and its Send back step.
    The shown step writes one value, under its output_key or its type's default."""
    by_id = {n["nodeId"]: n for n in nodes}
    out = {}
    for n in nodes:
        if n.get("nodeType") != APPROVAL:
            continue
        config = _config(n)
        show = config.get("show") if isinstance(config.get("show"), str) else ""
        shown = by_id.get(show)
        shown_config = _config(shown) if shown else {}
        show_key = (shown_config.get("output_key") or "").strip() if isinstance(shown_config.get("output_key"), str) else ""
        if shown and not show_key:
            show_key = node_types.default_output_key(shown["nodeType"], shown_config) or ""
        send_back = config.get("send_back") if config.get("send_back") in by_id else None
        out[n["nodeId"]] = {
            "name": n.get("name") or "Approval",
            "show": show if shown else "",
            "show_name": (shown or {}).get("name") or "",
            "show_key": show_key,
            "send_back": send_back,
            "send_back_name": by_id[send_back].get("name") or "" if send_back else "",
        }
    return out


def _config(node: dict) -> dict:
    raw = node.get("config") or {}
    if isinstance(raw, str):
        try:
            raw = json.loads(raw or "{}")
        except ValueError:
            raw = {}
    return raw if isinstance(raw, dict) else {}


def shown_text(value) -> str:
    """The shown step's response as the person reads it: text as written; a
    structured response as indented JSON. Approve passes this same text on."""
    if value is None or value is route._MISSING:
        return ""
    if isinstance(value, str):
        return value
    return json.dumps(value, ensure_ascii=False, indent=2)


def decision_of(state: dict, node_id: str):
    """The route label for this step's last decision."""
    decision = ((state.get("scratch") or {}).get(result_key(node_id)) or {}).get("decision")
    if decision == approvals.APPROVE:
        return APPROVED
    if decision == approvals.CHANGES:
        return CHANGES
    return NOT_APPROVED


def node(node_id: str, spec: dict):
    async def run(state: dict) -> dict:
        config = (state.get("node_configs") or {}).get(node_id) or {}
        max_rounds = rounds_of(config)
        question = _render_template(config.get("question") or DEFAULT_QUESTION, state).strip() or DEFAULT_QUESTION
        last = (state.get("scratch") or {}).get(result_key(node_id)) or {}
        round_ = int(last.get("round") or 0) + 1 if last.get("decision") == approvals.CHANGES else 1
        content = shown_text(route.resolve(spec["show_key"], state) if spec["show_key"] else None)
        request = approvals.approval_request(
            node=node_id, name=spec["name"], question=question, shown_node=spec["show"],
            shown_name=spec["show_name"], content=content, round_=round_, max_rounds=max_rounds,
            can_change=bool(spec["send_back"]) and round_ < max_rounds,
        )
        logger.info("Node APPROVAL (%s): asking, round %d of %d", node_id, round_, max_rounds)
        answer = approvals.read_answer(request, interrupt(request))
        if answer.refused:
            logger.info("Node APPROVAL (%s): answer counted as Reject (%s)", node_id, answer.refused)
        outcome = {"decision": answer.decision, "round": round_, "max_rounds": max_rounds,
                   "question": question, "shown": spec["show_name"]}
        if answer.note:
            outcome["note"] = answer.note
        if answer.decision == approvals.CHANGES:
            outcome["sent_back"] = spec["send_back_name"]
        scratch = {result_key(node_id): outcome, "approval": outcome}
        if answer.decision == approvals.APPROVE:
            scratch["approved"] = content
        elif answer.decision == approvals.CHANGES:
            scratch[approvals.feedback_key(spec["send_back"])] = {"response": content, "note": answer.note}
        logger.info("Node APPROVAL (%s): %s", node_id, OUTCOMES.get(answer.decision, answer.decision))
        return {"scratch": scratch,
                **_trace_entry(APPROVAL, question, OUTCOMES.get(answer.decision, answer.decision))}

    run.__name__ = f"approval_{node_id.lower()}"
    return run
