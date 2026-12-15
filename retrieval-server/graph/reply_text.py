"""The text of a model's reply, read by phase.

OpenAI's Responses API can send one reply as two messages: a "commentary"
message (what the model is about to do) and a "final_answer" message. Each
message opens with a text block that names its phase, and the text after it
belongs to that phase until the next one opens. When a reply has a
final_answer, that text alone is its answer. A reply without one (a tool
round's "Let me look that up.") is all commentary, and that text is its
text. Content without phases (other vendors, older models) is read whole.
"""
from typing import Optional

COMMENTARY = "commentary"
FINAL_ANSWER = "final_answer"


def reply_text(content) -> str:
    """The text of a model reply's content: a string, or a list of blocks."""
    if isinstance(content, str):
        return content
    if not isinstance(content, list):
        return str(content)
    parts: list[tuple[Optional[str], str]] = []
    phase = None
    for block in content:
        if isinstance(block, dict):
            phase = block.get("phase") or phase
            parts.append((phase, block.get("text", "")))
        else:
            parts.append((phase, str(block)))
    if any(p == FINAL_ANSWER for p, _ in parts):
        parts = [(p, text) for p, text in parts if p == FINAL_ANSWER]
    return "".join(text for _, text in parts)


class _Call:
    __slots__ = ("phase", "held", "answered")

    def __init__(self):
        self.phase: Optional[str] = None
        self.held: list[str] = []
        self.answered = False


class StreamedReplies:
    """Reads the text of streamed replies the way reply_text reads a whole
    one. A streamed reply names a message's phase once, on the empty block
    that opens it; the deltas after it carry no phase. Text that isn't the
    final answer is held until the call ends, so only the answer streams.
    Calls are told apart by their run id."""

    def __init__(self):
        self._calls: dict = {}

    def feed(self, run_id, chunk) -> str:
        """The text of one streamed chunk that belongs to the answer."""
        content = getattr(chunk, "content", None)
        if not isinstance(content, list):
            return content if isinstance(content, str) else ""
        call = self._calls.get(run_id)
        out = []
        for block in content:
            if not (isinstance(block, dict) and block.get("type") == "text"):
                continue
            if block.get("phase"):
                call = self._calls.setdefault(run_id, _Call())
                call.phase = block["phase"]
                call.answered = call.answered or call.phase == FINAL_ANSWER
            text = block.get("text", "")
            if call is not None and call.phase not in (None, FINAL_ANSWER):
                call.held.append(text)
            else:
                out.append(text)
        return "".join(out)

    def end(self, run_id) -> str:
        """The call ended. Its held text when it gave no final answer (the
        reply's text then, as reply_text reads it), else ""."""
        call = self._calls.pop(run_id, None)
        if call is None or call.answered:
            return ""
        return "".join(call.held)
