"""What a run asks the person to approve, and how their answer is read.

An Approval step and a call to a tool flagged "Ask before using" pause the run
with one request (published as `awaiting_input`) and resume with one answer
(POST /runs/{id}/resume). The person picks Approve, Ask for changes (with a
note) or Reject. Anything that isn't a valid answer to the open request counts
as Reject, so a gate fails closed: a malformed body, a note that's missing or
too long, Ask for changes when it isn't offered, or an answer naming another
request (a late answer to an earlier round can never approve a later one).

tests/fixtures/hitl/ holds the contract: every request and answer shape, and
the decision each answer comes to. The apps test against copies of it.
"""
from dataclasses import dataclass
from typing import Optional

from graph import messages

APPROVAL = "approval"
TOOL_APPROVAL = "tool_approval"
TYPES = (APPROVAL, TOOL_APPROVAL)

APPROVE = "approve"
CHANGES = "changes"
REJECT = "reject"
# Not the person's: the run's wait ran out (runs.agent_run resumes with it).
NO_REPLY = "no_reply"
NO_REPLY_ANSWER = {"decision": NO_REPLY}

NOTE_MAX_CHARS = 2000


def feedback_key(node_id: str) -> str:
    """Scratch key where an Approval step leaves its Send back step the shown
    response and the person's note: {"response", "note"} (llm_node reads it)."""
    return f"feedback:{node_id}"


def changes_message(note: str) -> str:
    """The person's message a Send back step gets after its last response."""
    return f"Please change this: {note}"


class ToolCallDenied(messages.CodedMessage, RuntimeError):
    """A call to a tool whose owner asks before every agent call wasn't
    approved: the step ends with this message."""


@dataclass(frozen=True)
class Answer:
    decision: str
    note: Optional[str] = None
    # Why an answer counted as Reject; for logs, never shown to the model.
    refused: Optional[str] = None


def approval_request(*, node: str, name: str, question: str, shown_node: str, shown_name: str,
                     content: str, round_: int, max_rounds: int, can_change: bool) -> dict:
    """An Approval step's request: `content` is the shown step's response,
    exactly as it wrote it; Approve passes that same text on."""
    return {
        "type": APPROVAL,
        "request_id": f"{node}:{round_}",
        "node": node,
        "name": name,
        "question": question,
        "shown_node": shown_node,
        "shown_name": shown_name,
        "content": content,
        "round": round_,
        "max_rounds": max_rounds,
        "can_change": can_change,
    }


def tool_approval_request(*, node: str, name: str, call_id: str, tool: str, label: str,
                          args: dict, index: int, count: int, can_change: bool = True) -> dict:
    """A gated tool call's request: `args` exactly as the model sent them, which
    is what runs if it's approved. `index` of `count` calls this round ask."""
    return {
        "type": TOOL_APPROVAL,
        "request_id": call_id,
        "node": node,
        "name": name,
        "tool": tool,
        "label": label,
        "args": args,
        "index": index,
        "count": count,
        "can_change": can_change,
    }


# The built-in tools' names in the apps (the editor's "Tools it may call");
# a customer's own tool goes by its name.
TOOL_LABELS = {
    "search_knowledge_base": "Knowledge search",
    "web_search": "Web search",
    "generate_pdf": "PDF",
    "write_todos": "Todos",
    "fs_write": "Scratch files",
    "fs_read": "Scratch files",
    "fs_list": "Scratch files",
    "spawn_agent": "Helpers",
    "search_memories": "Memories",
    "similarity": "Similarity",
}


def tool_label(name: str) -> str:
    return TOOL_LABELS.get(name, name)


def declined_result(answer: Answer) -> str:
    """What the model reads as the result of a gated call that didn't run."""
    if answer.decision == CHANGES:
        return (f"The person didn't run this and asked for changes: {answer.note}\n"
                "Adjust the call to what they asked, or carry on without it.")
    if answer.decision == NO_REPLY:
        return "The person didn't answer in time, so this call didn't run. Carry on without it."
    return "The person rejected this call. Don't try it again; carry on without it."


def asked(answer: Answer) -> dict:
    """A gated call's record of the person's answer, for the activity log."""
    out = {"decision": answer.decision}
    if answer.note:
        out["note"] = answer.note
    return out


def read_answer(request: dict, value) -> Answer:
    """The decision `value` (a resume body) comes to for the open `request`."""
    if not isinstance(value, dict):
        return Answer(REJECT, refused="not an object")
    decision = value.get("decision")
    if decision == NO_REPLY:
        return Answer(NO_REPLY)
    if value.get("request_id") != request.get("request_id"):
        return Answer(REJECT, refused="answers another request")
    if decision == APPROVE:
        return Answer(APPROVE)
    if decision == REJECT:
        return Answer(REJECT)
    if decision == CHANGES:
        if not request.get("can_change"):
            return Answer(REJECT, refused="changes not offered")
        note = value.get("note")
        note = note.strip() if isinstance(note, str) else ""
        if not note:
            return Answer(REJECT, refused="changes without a note")
        if len(note) > NOTE_MAX_CHARS:
            return Answer(REJECT, refused="note too long")
        return Answer(CHANGES, note)
    return Answer(REJECT, refused="unknown decision")
