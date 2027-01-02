"""A conversation that a vendor refuses as longer than its model reads.

The proxy leaves out the older turns it can tell are too much, by an estimate
(characters / 4). Code, tables and some languages take more tokens than that,
and some vendors count the answer in the same limit. What they refuse is sent
again without its older turns. A refused request costs nothing.
"""
import re

# The vendors' ways to say it, in lower case; matched against the exception's type and message.
TOO_LONG_MARKERS = (
    "context length", "context_length", "contextwindow", "context window", "maximum context", "exceed context limit",
    "prompt is too long", "input is too long", "exceeds the maximum number of tokens", "maximum prompt length",
    "exceeded model token limit", "range of input length should be", "request_too_large",
)

# How often a refused conversation is cut in half: an estimate is at most about four times too low, and the
# answer's room comes on top.
MOST_CUTS = 3

_MISSING = (
    "<earlier_turns_missing>\n"
    "Older turns of this conversation are not here: it is longer than you can read at once. "
    "The turns that follow are its latest, word for word.\n"
    "When something depends on the older turns, say that you no longer have them instead of guessing what they said.\n"
    "</earlier_turns_missing>"
)
_IMAGE_CHARS = 6_400
_TURN_CHARS = 32

# What the proxy puts before the first prompt it sends (SnapshotRenderer, LeftOutNote).
_SNAPSHOT = re.compile(r"\A<conversation_snapshot[ >].*?</conversation_snapshot>", re.DOTALL)
_LEFT_OUT = re.compile(r"\A<earlier_turns_missing>.*?</earlier_turns_missing>", re.DOTALL)


def is_too_long(e: BaseException) -> bool:
    low = f"{type(e).__name__}: {e}".lower()
    return any(marker in low for marker in TOO_LONG_MARKERS)


def _chars(turn: dict) -> int:
    parts = [turn.get("content") or "", *(str(c) for c in turn.get("tool_calls") or []),
             *((r.get("content") or "") for r in turn.get("tool_results") or [])]
    return sum(map(len, parts)) + _IMAGE_CHARS * len(turn.get("images") or []) + _TURN_CHARS


def _lead(turns: list[dict]) -> str:
    """What stands for the turns left out: the snapshot or the note the conversation already had, and the note."""
    first = next((t.get("content") or "" for t in turns if t.get("role", "user") == "user"), "")
    if note := _LEFT_OUT.match(first):
        return note.group()
    snapshot = _SNAPSHOT.match(first)
    return f"{snapshot.group()}\n\n{_MISSING}" if snapshot else _MISSING


def latest_turns(turns: list[dict], cuts: int, may_be_empty: bool) -> tuple[list[dict], str]:
    """The latest of [turns] that come to at most 1/2^cuts of them, from a prompt on so that exchanges stay whole,
    and what goes before the first prompt that is sent then. With none that small: nothing, or the last exchange
    when the message being answered belongs to it (may_be_empty False)."""
    if cuts <= 0:
        return turns, ""
    most = sum(map(_chars, turns)) >> cuts
    kept, size = None, 0
    for i in range(len(turns) - 1, -1, -1):
        size += _chars(turns[i])
        if size > most and (may_be_empty or kept is not None):
            break
        if turns[i].get("role", "user") == "user" and not turns[i].get("tool_results"):
            kept = i
    latest = turns[kept:] if kept is not None else ([] if may_be_empty else turns)
    if len(latest) == len(turns):
        return turns, ""
    return latest, _lead(turns)
