"""Message rows as the proxy's message APIs answer them (ConversationService):
a reply as GenerateTextResponse, a prompt as Prompt, a message's usage as
MessageUsageResponse; and the message tree.

Messages are insert-only. Each names the message it follows
(`previousMessageId`); two messages following the same one are siblings, a
fork in the tree (a regenerated reply, a second vendor, or two devices
writing the same conversation). A history read lists them by sequence, as the
proxy does.
"""
import functools
import json
from typing import Iterable, Optional

from items.common import Refused, json_or_none
from turn_semantics import ids

TABLE = "Message"
_VENDOR_ERROR_PREFIX = "TURN_"
# How many messages that aren't stored a thread goes over, as many as in the proxy.
MOST_GAPS = 8


def ordered(messages: Iterable[dict]) -> list[dict]:
    """By sequence, createdAt breaking the ties racing vendor streams leave (the fork's order)."""
    return sorted(messages, key=_place)


def children(messages: Iterable[dict], message_id: Optional[str]) -> list[dict]:
    """The messages that follow `message_id` (the roots for None): siblings of one another."""
    wanted = message_id or ""
    return ordered(m for m in messages if (m.get("previousMessageId") or "") == wanted)


class Parents:
    """What each message of one chat follows: the message it names or, when that isn't stored, the prompt that it
    answered, as a reply that couldn't be saved. The newest message before it when that isn't found either, or the
    id isn't of this chat. The proxy has the same rule (MissingParent); tests/fixtures/chat_parents.json holds both to it."""

    def __init__(self, messages: Iterable[dict]):
        self.by_id = {m["messageId"]: m for m in messages}

    def of(self, child: dict) -> Optional[dict]:
        """The message that `child` follows; None at the start of a branch."""
        named = child.get("previousMessageId")
        return (self.by_id.get(named) or self.before(child)) if named else None

    @functools.cached_property
    def _answered(self) -> dict[str, dict]:
        """The prompts by the ids that their replies get, one of each vendor (turn_semantics.ids)."""
        vendors = {"OPENAI", "CLAUDE", "GEMINI"} | {vendor for m in self.by_id.values() if (vendor := vendor_of(m))}
        return {ids.response_message_id(m["messageId"], vendor): m for m in self.by_id.values() if m.get("role") == "user" for vendor in vendors}

    def before(self, child: Optional[dict], named: Optional[str] = None) -> Optional[dict]:
        """What `child` follows when the message it names isn't stored; for None, a prompt that isn't stored yet and names `named`."""
        if child is not None:
            named = child.get("previousMessageId")
        if named and named in self._answered:
            return self._answered[named]
        messages, order = self.by_id.values(), _place
        if child is not None and int(child.get("sequence") or 0):
            messages = (m for m in messages if _place(m)[0] < _place(child)[0])
        elif child is not None:
            # 0 is also the number of a prompt that an earlier release stored after a message that isn't there: its time tells its place.
            order = _time_first
            messages = (m for m in messages if _place(m)[1] < _place(child)[1])
        return max(messages, key=order, default=None)


def _place(message: dict) -> tuple:
    return int(message.get("sequence") or 0), message.get("createdAt") or "", message.get("messageId") or ""


def _time_first(message: dict) -> tuple:
    return _place(message)[1], *_place(message)


def thread(messages: Iterable[dict], message_id: str) -> list[dict]:
    """The branch ending at `message_id`, oldest first (the proxy's threadHeads)."""
    parents = Parents(messages)
    out: dict[str, dict] = {}
    current, gaps = parents.by_id.get(message_id), 0
    while current is not None and current["messageId"] not in out:
        out[current["messageId"]] = current
        gaps += bool(current.get("previousMessageId")) and current["previousMessageId"] not in parents.by_id
        current = parents.of(current) if gaps <= MOST_GAPS else None
    return list(reversed(out.values()))


def insert(storage, account_id: str, item: dict) -> bool:
    """Writes a message that isn't there yet; an existing id is left as it is."""
    if storage.get_item(account_id, TABLE, {"messageId": item["messageId"]}) is not None:
        return False
    storage.put_item(account_id, TABLE, item)
    return True


def vendor_of(message: dict) -> Optional[str]:
    config = (message.get("aiConfig") or [None])[0]
    return config.get("aiVendor") if isinstance(config, dict) else None


def model_of(message: dict) -> Optional[str]:
    config = (message.get("aiConfig") or [None])[0]
    return config.get("model") if isinstance(config, dict) else None


def attachment_refs(message: dict) -> list[dict]:
    """The message's attachments as AttachmentRef (filename null when absent)."""
    return [{"attachmentId": a.get("attachmentId"), "s3Key": a.get("s3Key"), "mediaType": a.get("mediaType"),
             "filename": a.get("filename")} for a in message.get("attachments") or [] if isinstance(a, dict)]


def cost_shares(message: dict) -> Optional[list[dict]]:
    """Message.costShares(): the per-model shares, null when the turn ran on one model."""
    shares = json_or_none(message.get("usageByModelJson"))
    if not isinstance(shares, list) or not shares:
        return None
    return [{"aiVendor": s.get("aiVendor"), "model": s.get("model"), "inputTokens": int(s.get("inputTokens") or 0),
             "outputTokens": int(s.get("outputTokens") or 0), "tokensReadFromCache": int(s.get("tokensReadFromCache") or 0),
             "costUsd": s.get("costUsd")} for s in shares if isinstance(s, dict)]


def _vendor_error(code) -> bool:
    return isinstance(code, str) and code.startswith(_VENDOR_ERROR_PREFIX)


def scrub_error(error):
    """StoredTextScrub.error: a vendor error (a TURN_ code) loses its detail."""
    if not isinstance(error, dict):
        return error
    return {k: v for k, v in error.items() if not (_vendor_error(error.get("code")) and k == "detail")}


def scrub_activity(element):
    """StoredTextScrub.activity: every event with a TURN_ error_code loses its error_detail, however deep."""
    if isinstance(element, list):
        return [scrub_activity(e) for e in element]
    if isinstance(element, dict):
        vendor = _vendor_error(element.get("error_code"))
        return {k: scrub_activity(v) for k, v in element.items() if not (vendor and k == "error_detail")}
    return element


def response_of(message: dict, *, viewer_is_author: bool = True) -> dict:
    """An assistant row as GenerateTextResponse in a history read."""
    error = json_or_none(message.get("errorJson"))
    activity = json_or_none(message.get("activityJson"))
    return {
        "text": message.get("text") or "",
        "aiVendor": vendor_of(message),
        "model": model_of(message),
        "conversationId": message.get("conversationId"),
        "messageId": message.get("messageId"),
        "inFlight": False,
        "runId": None,
        "inputTokens": message.get("inputTokens"),
        "outputTokens": message.get("outputTokens"),
        "totalTokens": message.get("totalTokens"),
        "tokensReadFromCache": message.get("tokensReadFromCache"),
        "reasoningTokens": message.get("reasoningTokens"),
        "costUsd": message.get("costUsd"),
        "reasoningCostUsd": message.get("reasoningCostUsd"),
        "usageByModel": cost_shares(message),
        "stopReason": message.get("stopReason"),
        "error": scrub_error(error) if error is not None else None,
        "activity": scrub_activity(activity) if activity is not None and viewer_is_author else None,
        "toolCalls": None,
        "webSources": json_or_none(message.get("webSourcesJson")) if viewer_is_author else None,
        "learnedFacts": json_or_none(message.get("learnedFactsJson")) if viewer_is_author else None,
        "generatedAttachments": attachment_refs(message),
    }


def in_flight(conversation_id: str, response_message_id: str, run_id: str, vendor: str, model: str) -> dict:
    """The placeholder of a run still generating its reply."""
    base = response_of({"conversationId": conversation_id, "messageId": response_message_id})
    return {**base, "aiVendor": vendor, "model": model or None, "inFlight": True, "runId": run_id,
            "generatedAttachments": []}


def prompt_of(message: dict) -> dict:
    return {"instructionId": message.get("instructionId") or "", "instructionVersion": message.get("instructionVersion") or "",
            "prompt": message.get("text") or "", "attachments": attachment_refs(message)}


def usage(storage, account_id: str, conversation_id: str, message_id: str) -> dict:
    """GET /message/usage: MessageUsageResponse of one of the partition's messages."""
    message = storage.get_item(account_id, TABLE, {"messageId": message_id})
    if message is None or message.get("conversationId") != conversation_id:
        raise Refused(404, "GENERATION_USAGE_NOT_FOUND")
    return {
        "inputTokens": message.get("inputTokens"),
        "outputTokens": message.get("outputTokens"),
        "totalTokens": message.get("totalTokens"),
        "tokensReadFromCache": message.get("tokensReadFromCache"),
        "reasoningTokens": message.get("reasoningTokens"),
        "costUsd": message.get("costUsd"),
        "reasoningCostUsd": message.get("reasoningCostUsd"),
        "usageByModel": cost_shares(message),
    }


def vendor_totals(messages: Iterable[dict]) -> list[dict]:
    """Whole-conversation usage and cost per vendor (VendorUsageTotals)."""
    groups: dict[str, list[dict]] = {}
    for message in messages:
        if message.get("role") == "assistant":
            groups.setdefault(vendor_of(message) or "UNKNOWN", []).append(message)

    def total(rows, field):
        return sum(int(r.get(field) or 0) for r in rows)

    def cost(rows, field):
        values = [r[field] for r in rows if r.get(field) is not None]
        return round(sum(values) * 1e10) / 1e10 if values else None

    return [{"aiVendor": vendor, "inputTokens": total(rows, "inputTokens"), "outputTokens": total(rows, "outputTokens"),
             "totalTokens": total(rows, "totalTokens"), "tokensReadFromCache": total(rows, "tokensReadFromCache"),
             "reasoningTokens": total(rows, "reasoningTokens"), "costUsd": cost(rows, "costUsd"),
             "reasoningCostUsd": cost(rows, "reasoningCostUsd")} for vendor, rows in groups.items()]


def activity_detail_key(account_id: str, conversation_id: str, message_id: str) -> Optional[str]:
    """Where a reply's step texts are kept (ActivityDetailRepository.key), under the partition's blob folder."""
    import re

    safe = re.compile(r"^[A-Za-z0-9_-]{1,128}$")
    if not all(safe.match(v or "") for v in (account_id, conversation_id, message_id)):
        return None
    return f"{account_id}/activity/{conversation_id}/{message_id}.json"


def activity_detail(storage, blobs, account_id: str, conversation_id: str, message_id: str) -> dict:
    """GET /conversation/{c}/messages/{m}/activity-detail: the reply's step texts, its author's only."""
    def not_found():
        return Refused(404, "CONVERSATION_MESSAGE_NOT_FOUND", messageId=message_id, conversationId=conversation_id)

    key = activity_detail_key(account_id, conversation_id, message_id)
    message = storage.get_item(account_id, TABLE, {"messageId": message_id}) if key else None
    if message is None or message.get("conversationId") != conversation_id or blobs is None:
        raise not_found()
    try:
        record = json.loads(blobs.read(key))
    except Exception:
        raise not_found()
    return scrub_activity(record)
