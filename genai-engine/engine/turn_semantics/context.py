"""A turn's thread within the model's budget (the proxy's ContextWindow.kt).

Estimates: characters / 4 (rounded up) over a message's text, tool calls and
tool results, 8 tokens of framing, 1,600 per image, a PDF 80 in history and
25,000 on the current message. The budget B is the model's input window less
the reply's output tokens, the system prompt, an 8,000-token reserve for tools
and memories and the snapshot cap; never above a deployment's cap.

The pin rule: the whole thread while it fits summarizeAt% of B, else the
latest turns behind the oldest snapshot at least C completed turns back whose
later turns fit; the newest candidate when none fits. The walk stops at the
pin, and a snapshot that can't be read gives way to the next older one.

Messages are the proxy's Message rows as dicts (messageId, role, text,
toolCallsJson, toolResultsJson, attachments [{mediaType}], previousMessageId,
contextSnapshot, forkedFromMessageId, customerId). A snapshot is a dict with
replyId, turn, turns {T: {"user", "reply"}}, authors and doc.
"""
from dataclasses import dataclass, field
from typing import Callable, Optional

from items.messages import MOST_GAPS

IMAGE_TOKENS = 1_600
HISTORY_FILE_TOKENS = 80
CURRENT_FILE_TOKENS = 25_000
MESSAGE_OVERHEAD_TOKENS = 8
TOOLS_AND_MEMORY_RESERVE_TOKENS = 8_000
PDF_MEDIA_TYPE = "application/pdf"
DEFAULT_MEDIA_TYPE = "application/octet-stream"


def estimate_tokens(chars: int) -> int:
    return (chars + 3) // 4


def _kind(media_type: Optional[str]) -> str:
    candidate = (media_type or "").split(";", 1)[0].strip().lower()
    if candidate == PDF_MEDIA_TYPE:
        return "pdf"
    if not candidate or candidate.startswith("image/") or candidate == DEFAULT_MEDIA_TYPE:
        return "image"
    return "other"


def estimate(message: dict, current: bool = False) -> int:
    chars = (len(message.get("text") or "") + len(message.get("toolCallsJson") or "")
             + len(message.get("toolResultsJson") or ""))
    kinds = [_kind(a.get("mediaType")) for a in message.get("attachments") or []]
    return (estimate_tokens(chars) + MESSAGE_OVERHEAD_TOKENS + kinds.count("image") * IMAGE_TOKENS
            + kinds.count("pdf") * (CURRENT_FILE_TOKENS if current else HISTORY_FILE_TOKENS))


def budget(max_input_tokens: Optional[int], max_output_tokens: int, system_prompt: str,
           snapshot_cap_tokens: int, cap: Optional[int] = None) -> Optional[int]:
    from_window = None
    if max_input_tokens and max_input_tokens > 0:
        from_window = (max_input_tokens - max_output_tokens - estimate_tokens(len(system_prompt))
                       - TOOLS_AND_MEMORY_RESERVE_TOKENS - snapshot_cap_tokens)
    candidates = [v for v in (from_window, cap) if v is not None]
    return min(candidates) if candidates else None


def measurable(text: str, tool_results_json: Optional[str], image_count: int) -> int:
    return estimate_tokens(len(text) + len(tool_results_json or "")) + image_count * IMAGE_TOKENS


@dataclass
class Settings:
    enabled: bool = True
    summarize_at_percent: int = 50
    turns_per_snapshot: int = 6


@dataclass
class Window:
    messages: list[dict]
    pinned: Optional[dict] = None
    block: Optional[str] = None
    last_turn: Optional[int] = None
    turns_since_snapshot: int = 0
    read: dict = field(default_factory=dict)

    def excluded_message_ids(self) -> list[str]:
        out: list[str] = []
        for m in self.messages:
            if m.get("role") != "assistant":
                continue
            for value in (m.get("messageId"), m.get("forkedFromMessageId")):
                if value and value not in out:
                    out.append(value)
        return out

    def turn_ids(self) -> dict[int, dict]:
        if self.pinned is None:
            return {}
        out = {int(t): ids for t, ids in (self.pinned.get("turns") or {}).items()}
        for number, messages in turns_of(self.messages, first_turn=self.pinned["turn"] + 1):
            reply = messages[-1]
            previous = reply.get("previousMessageId")
            user = previous if any(m.get("messageId") == previous for m in messages) else messages[0]["messageId"]
            out[number] = {"user": user, "reply": reply["messageId"]}
        return out

    def payload(self, conversation_id: str) -> Optional[dict]:
        excluded, turns = self.excluded_message_ids(), self.turn_ids()
        if not conversation_id or (not excluded and not turns):
            return None
        authors = set((self.pinned or {}).get("authors") or []) | {m.get("customerId") for m in self.messages}
        return {
            "conversation_id": conversation_id,
            "exclude_message_ids": excluded,
            "turns": {str(t): turns[t] for t in sorted(turns)},
            "authors": sorted(a for a in authors if a) if self.pinned is not None else [],
            "pinned_turn": (self.pinned or {}).get("turn"),
        }


def turns_of(chain: list[dict], first_turn: int = 1) -> list[tuple[int, list[dict]]]:
    turns, pending = [], []
    for message in chain:
        pending.append(message)
        if message.get("role") == "assistant":
            turns.append((first_turn + len(turns), pending))
            pending = []
    return turns


def build(previous_message_id: Optional[str], current: dict, settings: Settings, budget_tokens: Optional[int],
          load_message: Callable[[str], Optional[dict]], load_snapshot: Callable[[str], Optional[dict]],
          render: Callable[[dict], str] = lambda snapshot: "",
          load_before: Callable[[dict], Optional[dict]] = lambda child: None) -> Window:
    """`load_before` answers the newest message before one whose parent isn't stored: the thread goes on from there."""
    if not previous_message_id:
        return Window([current], last_turn=0)
    pinning = settings.enabled and budget_tokens is not None and budget_tokens > 0
    threshold = budget_tokens * settings.summarize_at_percent // 100 if budget_tokens is not None else float("inf")
    min_turns_after = settings.turns_per_snapshot

    walked: list[dict] = []
    seen = {current.get("messageId")}
    completed_at: list[int] = []
    state = {"completed": 0, "next": previous_message_id, "gaps": 0}
    total = estimate(current, current=True)
    turns_since_snapshot = None
    fitting = fallback = None

    def step() -> Optional[dict]:
        message_id = state["next"]
        if not message_id or message_id in seen:
            return None
        message = load_message(message_id)
        if message is None and state["gaps"] < MOST_GAPS:
            state["gaps"] += 1
            message = load_before(walked[-1] if walked else current)
        if message is None or message["messageId"] in seen:
            return None
        seen.add(message["messageId"])
        walked.append(message)
        completed_at.append(state["completed"])
        if message.get("role") == "assistant":
            state["completed"] += 1
        state["next"] = message.get("previousMessageId")
        return message

    while True:
        message = step()
        if message is None:
            break
        index = len(walked) - 1
        if message.get("role") == "assistant" and message.get("contextSnapshot"):
            after = completed_at[index]
            if turns_since_snapshot is None:
                turns_since_snapshot = after
            if pinning and after >= min_turns_after:
                if total <= threshold:
                    fitting = index
                elif fitting is None:
                    fallback = index
                    break
        total += estimate(message)
        if pinning and total > threshold and fitting is not None:
            break

    pin_index = (fitting if fitting is not None else fallback) if pinning and total > threshold else None
    while pin_index is not None:
        reply = walked[pin_index]
        try:
            snapshot = load_snapshot(reply["messageId"])
        except Exception:
            snapshot = None
        if snapshot is not None and snapshot.get("replyId") == reply["messageId"] and (snapshot.get("turn") or 0) > 0:
            verbatim = list(reversed(walked[:pin_index])) + [current]
            return Window(
                messages=verbatim, pinned=snapshot, block=render(snapshot),
                last_turn=snapshot["turn"] + completed_at[pin_index],
                turns_since_snapshot=turns_since_snapshot if turns_since_snapshot is not None else state["completed"],
                read={m["messageId"]: m for m in walked},
            )
        pin_index = _older_snapshot_reply(walked, pin_index, step)

    while step() is not None:
        pass
    turns_walked = sum(1 for m in walked if m.get("role") == "assistant")
    return Window(
        messages=list(reversed(walked)) + [current], last_turn=turns_walked,
        turns_since_snapshot=turns_since_snapshot if turns_since_snapshot is not None else turns_walked,
        read={m["messageId"]: m for m in walked},
    )


def _older_snapshot_reply(walked: list[dict], start: int, step) -> Optional[int]:
    for index in range(start + 1, len(walked)):
        if walked[index].get("role") == "assistant" and walked[index].get("contextSnapshot"):
            return index
    while True:
        message = step()
        if message is None:
            return None
        if message.get("role") == "assistant" and message.get("contextSnapshot"):
            return len(walked) - 1
