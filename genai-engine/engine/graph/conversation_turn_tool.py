"""read_conversation_turn: the exact words of an earlier turn of this
conversation.

When a conversation outgrows the model's window, the proxy sends the latest
turns verbatim behind a pinned context snapshot that tags every item with
its turn (T1, T2, …). A snapshot keeps the gist; this tool gets the detail
it dropped: the user's message and the reply of turn t on this branch, read
from DynamoDB (no embeddings).

The model passes only a turn number. The ids behind it come from the
request's context_window.turns, the map the proxy built from the pinned
snapshot and the verbatim turns, and the rows are read by the run's own
conversation id; a row written by anyone but the run's customer or the
conversation's authors is refused. So the model can name a turn, never a
message, and never reach another conversation.

EXPLICIT-ONLY (tools_runtime): a TOOL_EXECUTOR node must name it in its
config's "tools" list. Lives in graph/ (not graph_tools/tools/) because it
reads this server's DynamoDB tables through graph.visibility.
"""
import asyncio
import logging
import os
import re

from encoding_library.observability import count
from graph_tools.base import GraphTool, ToolContext, ToolResult

logger = logging.getLogger(__name__)

MESSAGE_TABLE_NAME = os.environ.get("MESSAGE_TABLE", "Message")

# One message's text the tool returns at most; the rest is cut with a note.
MAX_MESSAGE_CHARS = 8_000

_TURN = re.compile(r"^\s*T?\s*(\d+)\s*$", re.IGNORECASE)


def _turn_number(value) -> int | None:
    if isinstance(value, bool):
        return None
    if isinstance(value, int):
        return value
    match = _TURN.match(str(value or ""))
    return int(match.group(1)) if match else None


def _cap(text: str) -> str:
    text = text or ""
    if len(text) <= MAX_MESSAGE_CHARS:
        return text
    return text[:MAX_MESSAGE_CHARS].rstrip() + f"\n[… {len(text) - MAX_MESSAGE_CHARS} more characters not shown]"


def _read_messages(conversation_id: str, message_ids: list[str], dynamodb=None) -> dict[str, dict]:
    """The rows of message_ids in conversation_id, by id; missing ones are absent."""
    from graph.visibility import _batch_get, _resource

    rows = _batch_get(
        dynamodb or _resource(), MESSAGE_TABLE_NAME,
        [{"conversationId": conversation_id, "messageId": message_id} for message_id in dict.fromkeys(message_ids)],
        "#id, #conv, #customer, #role, #text",
        {"#id": "messageId", "#conv": "conversationId", "#customer": "customerId", "#role": "role", "#text": "text"},
    )
    return {row["messageId"]: row for row in rows}


class ReadConversationTurnTool(GraphTool):
    name = "read_conversation_turn"
    credential_ref = None
    description = (
        "Read an earlier turn of this conversation word for word: the user's "
        "message and the reply. Use it when the conversation snapshot at the "
        "start of the conversation summarizes a turn (tagged T1, T2, …; the "
        "user's first message is T1) and you need its exact wording, numbers, "
        "code or details the summary left out, such as when the user asks what "
        "they or you said earlier. Read the turn instead of saying you can't "
        "see it."
    )
    parameters = {
        "type": "object",
        "properties": {
            "t": {
                "type": "integer",
                "description": "The turn number, as the snapshot tags it (T3 → 3).",
            },
        },
        "required": ["t"],
    }

    async def run(self, args: dict, context: ToolContext) -> ToolResult:
        window = context.runtime.get("context_window") or {}
        conversation_id = window.get("conversation_id")
        turns = window.get("turns") or {}
        if not conversation_id or not turns:
            return ToolResult(content=(
                "No earlier turn of this conversation is summarized: every turn is "
                "in the conversation as written. Answer from it."
            ))

        known = sorted(int(t) for t in turns if str(t).isdigit())
        if not known:
            return ToolResult(content=(
                "No earlier turn of this conversation is summarized: every turn is "
                "in the conversation as written. Answer from it."
            ))
        t = _turn_number(args.get("t"))
        ids = turns.get(str(t)) if t is not None else None
        if not ids:
            count("conversation_turn_read_total", status="unknown_turn")
            return ToolResult(content=(
                f"There is no turn {args.get('t')} in this conversation. "
                f"The turns you can read are T{known[0]}–T{known[-1]}."
            ))

        try:
            rows = await asyncio.to_thread(_read_messages, conversation_id, [ids["user"], ids["reply"]])
        except Exception as e:
            count("conversation_turn_read_total", status="error")
            logger.error("read_conversation_turn: read FAILED for conversation=%s turn=%s — %s", conversation_id, t, e)
            return ToolResult(content=(
                f"Turn T{t} could not be read right now. Answer from the snapshot, "
                "and say its exact wording could not be checked."
            ))

        allowed = {context.customer_id, *(window.get("authors") or [])}
        user, reply = rows.get(ids["user"]), rows.get(ids["reply"])
        for row in (user, reply):
            if row is None or row.get("conversationId") != conversation_id or row.get("customerId") not in allowed:
                count("conversation_turn_read_total", status="refused")
                logger.warning(
                    "read_conversation_turn: refused turn %s of conversation=%s for customer=%s (row %s)",
                    t, conversation_id, context.customer_id, "missing" if row is None else "not theirs",
                )
                return ToolResult(content=(
                    f"Turn T{t} can't be read: it is no longer in this conversation. "
                    "Answer from the snapshot."
                ))

        count("conversation_turn_read_total", status="ok")
        pinned = window.get("pinned_turn")
        lines = [f"Turn T{t} of this conversation, word for word:", ""]
        if pinned is not None and t > pinned:
            lines += ["(This turn is also in the conversation above, after the snapshot.)", ""]
        lines += ["User:", _cap(user.get("text") or "(no text)"), "", "Assistant:", _cap(reply.get("text") or "(no text)")]
        return ToolResult(content="\n".join(lines))
