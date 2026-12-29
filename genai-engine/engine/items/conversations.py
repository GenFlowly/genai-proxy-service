"""Conversations in both spaces, as the proxy's ConversationService and
ConversationManagementService answer them: listings with `space` and paging,
pinned, history (GET /chat), title, pin, read, fork, project assignment and
delete.

A Conversation row is the proxy's: conversationId, client, title, projectId,
pinnedAt, archivedAt, parentConversationId, vendors, lastReplyAt, lastReadAt,
pendingRuns, createdAt, updatedAt and `space` ("build" only; absent is chat).
The partition owns every row it holds, so its role on each is OWNER.
"""
import uuid
from typing import Optional

from items import common, messages, projects
from items.common import Refused

TABLE = "Conversation"
OWNER = "OWNER"
MAX_TITLE = 200
LIST_KEYS = ("updatedAt", "conversationId")
PINNED_KEYS = ("pinnedAt", "conversationId")
_PENDING_DELIM = "\u001f"


def get(storage, account_id: str, conversation_id: Optional[str]) -> Optional[dict]:
    return storage.get_item(account_id, TABLE, {"conversationId": conversation_id}) if conversation_id else None


def set_fields(storage, account_id: str, conversation_id: str, changes: dict) -> Optional[dict]:
    return storage.update_item(account_id, TABLE, {"conversationId": conversation_id}, changes)


def change(storage, account_id: str, row: dict, changes: dict, *, moves: Optional[bool] = None) -> None:
    """A person's change to the conversation, with its time: now when it `moves` the conversation to the
    top of its list, as a change to a Chat conversation does on the website, else a millisecond after the
    time it had. Always later than that, since the sync goes by it."""
    moves = common.space_of(row) == common.SPACE_CHAT if moves is None else moves
    at = row.get("updatedAt")
    set_fields(storage, account_id, row["conversationId"], {**changes, "updatedAt": common.later_than(at) if moves else common.just_after(at)})


def is_unread(row: dict) -> bool:
    """A reply saved after the owner's last read; no read stamp counts as read (isUnread)."""
    replied, read = row.get("lastReplyAt"), row.get("lastReadAt")
    return bool(replied and read and replied > read)


def _vendors(storage, account_id: str, row: dict) -> Optional[list[str]]:
    """The row's vendors, else those of its messages (resolveVendors), null when none."""
    if row.get("vendors"):
        return sorted(set(row["vendors"]))
    found = sorted({c.get("aiVendor") for m in storage.conversation_messages(account_id, row["conversationId"])
                    for c in m.get("aiConfig") or [] if isinstance(c, dict) and c.get("aiVendor")})
    return found or None


def summary(storage, account_id: str, row: dict, project_names: Optional[dict] = None) -> dict:
    """ConversationSummary."""
    project_id = row.get("projectId") or None
    return {
        "conversationId": row["conversationId"],
        "title": row.get("title"),
        "createdAt": row.get("createdAt"),
        "updatedAt": row.get("updatedAt"),
        "role": OWNER,
        "archivedAt": None,
        "pinnedAt": row.get("pinnedAt"),
        "vendors": _vendors(storage, account_id, row),
        "projectId": project_id,
        "projectName": (project_names or {}).get(project_id) if project_id and project_names is not None else None,
        "parentConversationId": row.get("parentConversationId"),
        "unread": is_unread(row),
        "space": common.space_of(row),
    }


def _listed(row: dict, space: str) -> bool:
    return not row.get("archivedAt") and common.space_of(row) == space


def _page_of(storage, account_id: str, chunk: list[dict], next_key, enrich: bool) -> dict:
    names = projects.names(storage, account_id) if enrich and any(r.get("projectId") for r in chunk) else None
    return {"conversations": [summary(storage, account_id, r, names) for r in chunk], "lastEvaluatedKey": next_key}


def listing(storage, account_id: str, *, space: str, page_size=None, cursor=None) -> dict:
    """GET /conversations?space=&pageSize=&lastEvaluatedKey=: newest activity first."""
    rows = storage.query(account_id, TABLE)
    chunk, next_key = common.page(rows, LIST_KEYS, common.page_size(page_size, 10), cursor,
                                  keep=lambda r: _listed(r, space))
    return _page_of(storage, account_id, chunk, next_key, enrich=True)


def pinned(storage, account_id: str, *, space: str, page_size=None, cursor=None) -> dict:
    """GET /conversations/pinned?space=: most recently pinned first."""
    rows = storage.query(account_id, TABLE)
    chunk, next_key = common.page(rows, PINNED_KEYS, common.page_size(page_size, 50), cursor,
                                  keep=lambda r: bool(r.get("pinnedAt")) and _listed(r, space))
    return _page_of(storage, account_id, chunk, next_key, enrich=True)


def in_project(storage, account_id: str, project_id: Optional[str], *, space: str, page_size=None, cursor=None) -> dict:
    """GET /projects/conversations?projectId=&space=: the project's, newest activity first, no project names."""
    if not project_id:
        raise common.missing("projectId")
    project = projects.get(storage, account_id, project_id)
    if project is not None and common.space_of(project) != space:
        raise Refused(400, "PROJECT_NOT_IN_CONVERSATION_SPACE")
    rows = storage.query(account_id, TABLE)
    chunk, next_key = common.page(rows, LIST_KEYS, common.page_size(page_size, 50), cursor,
                                  keep=lambda r: r.get("projectId") == project_id and not r.get("archivedAt"))
    return _page_of(storage, account_id, chunk, next_key, enrich=False)


def _pending_runs(row: dict) -> list[dict]:
    out = []
    for entry in row.get("pendingRuns") or []:
        parts = (entry.split(_PENDING_DELIM) + ["", "", "", ""])[:4]
        if parts[0] and parts[1]:
            out.append({"responseMessageId": parts[0], "runId": parts[1], "vendor": parts[2], "model": parts[3]})
    return out


def history(storage, account_id: str, conversation_id: Optional[str], *, sender: Optional[dict] = None) -> dict:
    """GET /chat?conversationId=: GetConversationResponse. Each user message opens a
    turn; the replies after it are its responses. A turn's parallel per-vendor copies
    (the same prompt, chained off the turn's own ids) merge into one pair, keeping the
    first copy's time. A run still generating adds its in-flight placeholder."""
    if not conversation_id:
        raise common.missing("conversationId")
    row = get(storage, account_id, conversation_id)
    if row is None:
        raise Refused(403, "ACCESS_DENIED")
    rows = messages.ordered(storage.conversation_messages(account_id, conversation_id))
    pairs: list[dict] = []
    turn_ids: set = set()
    turn_prompt = None
    i = 0
    while i < len(rows):
        message = rows[i]
        if message.get("role") == "user":
            duplicate = bool(pairs) and message.get("text") == turn_prompt and (message.get("previousMessageId") or "") in turn_ids
            responses = []
            while i + 1 < len(rows) and rows[i + 1].get("role") == "assistant":
                reply = rows[i + 1]
                author = (reply.get("customerId") or account_id) == account_id
                responses.append(messages.response_of(reply, viewer_is_author=author))
                i += 1
            if duplicate:
                turn_ids.add(message["messageId"])
                pairs[-1] = {**pairs[-1], "responses": pairs[-1]["responses"] + responses}
            else:
                turn_ids = {message["messageId"]}
                turn_prompt = message.get("text")
                pairs.append({"prompt": messages.prompt_of(message), "responses": responses,
                              "promptCreatedAt": message.get("createdAt"),
                              "sender": sender if sender is not None else {"customerId": message.get("customerId") or account_id,
                                                                           "name": None, "picture": None},
                              "promptMessageId": message["messageId"]})
        i += 1

    pending = _pending_runs(row)
    if pending and pairs:
        have = {r.get("messageId") for r in pairs[-1]["responses"]}
        holders = [messages.in_flight(conversation_id, p["responseMessageId"], p["runId"], p["vendor"], p["model"])
                   for p in pending if p["responseMessageId"] not in have]
        if holders:
            pairs[-1] = {**pairs[-1], "responses": pairs[-1]["responses"] + holders}
    return {
        "promptAndResponseList": pairs,
        "title": row.get("title"),
        "role": OWNER,
        "vendorTotals": messages.vendor_totals(rows),
        "pendingRunId": pending[0]["runId"] if pending else None,
        "space": common.space_of(row),
        "contentWithheld": False,
    }


def _title_from(text) -> Optional[str]:
    from turn_semantics.turn import TITLE_CHARS

    words = " ".join(text.split()) if isinstance(text, str) else ""
    return words[:TITLE_CHARS] or None


def title(storage, account_id: str, body) -> dict:
    """POST /conversation/title {conversationId, prompt, instructionName?}: the title it has,
    else one from the prompt (no model call on this host; a title agent writes the row when it runs)."""
    if not isinstance(body, dict) or not isinstance(body.get("conversationId"), str) or not isinstance(body.get("prompt"), str):
        raise Refused(400, "INVALID_REQUEST_FORMAT")
    row = get(storage, account_id, body["conversationId"])
    if row is None:
        raise Refused(403, "ACCESS_DENIED")
    if (row.get("title") or "").strip():
        return {"title": row["title"]}
    first = next((m.get("text") for m in messages.ordered(storage.conversation_messages(account_id, row["conversationId"]))
                  if m.get("role") == "user"), None)
    found = _title_from(body["prompt"]) or _title_from(first)
    if found:
        change(storage, account_id, row, {"title": found[:MAX_TITLE]})
    return {"title": found}


def _owned(storage, account_id: str, conversation_id: Optional[str], refusal: str) -> dict:
    if not conversation_id:
        raise common.missing("conversationId")
    row = get(storage, account_id, conversation_id)
    if row is None:
        raise Refused(403, refusal, customerId=account_id, conversationId=conversation_id)
    return row


def pin(storage, account_id: str, conversation_id: Optional[str]) -> dict:
    row = _owned(storage, account_id, conversation_id, "CONVERSATION_PIN_FORBIDDEN")
    change(storage, account_id, row, {"pinnedAt": common.now_iso()})
    return common.STATUS_SUCCESS


def unpin(storage, account_id: str, conversation_id: Optional[str]) -> dict:
    row = _owned(storage, account_id, conversation_id, "CONVERSATION_UNPIN_FORBIDDEN")
    change(storage, account_id, row, {"pinnedAt": None})
    return common.STATUS_SUCCESS


def mark_read(storage, account_id: str, conversation_id: Optional[str]) -> dict:
    """POST /conversation/read: a no-op for a conversation the partition doesn't hold."""
    if not conversation_id:
        raise common.missing("conversationId")
    if get(storage, account_id, conversation_id) is not None:
        set_fields(storage, account_id, conversation_id, {"lastReadAt": common.now_iso()})
    return common.STATUS_SUCCESS


def assign_project(storage, account_id: str, conversation_id: Optional[str], project_id: Optional[str]) -> dict:
    if not conversation_id or not project_id:
        raise common.missing("conversationId, projectId")
    row = _owned(storage, account_id, conversation_id, "CONVERSATION_ASSIGN_PROJECT_FORBIDDEN")
    project = projects.get(storage, account_id, project_id)
    if project is None:
        raise Refused(404, "PROJECT_NOT_FOUND")
    if common.space_of(project) != common.space_of(row):
        raise Refused(400, "PROJECT_NOT_IN_CONVERSATION_SPACE")
    change(storage, account_id, row, {"projectId": project_id}, moves=True)
    return common.STATUS_SUCCESS


def unassign_project(storage, account_id: str, conversation_id: Optional[str]) -> dict:
    row = _owned(storage, account_id, conversation_id, "CONVERSATION_UNASSIGN_PROJECT_FORBIDDEN")
    change(storage, account_id, row, {"projectId": None}, moves=False)
    return common.STATUS_SUCCESS


def fork(storage, account_id: str, conversation_id: Optional[str], message_id: Optional[str]) -> dict:
    """POST /conversation/fork?conversationId=&messageId=: a new conversation of the same
    space with a copy of every message up to and including `message_id`, fresh ids and
    remapped chains, each copy naming its source; pin and project carried over."""
    if not conversation_id or not message_id:
        raise common.missing("conversationId, messageId")
    source = get(storage, account_id, conversation_id)
    if source is None:
        raise Refused(403, "ACCESS_DENIED")
    rows = messages.ordered(storage.conversation_messages(account_id, conversation_id))
    index = next((i for i, m in enumerate(rows) if m.get("messageId") == message_id), -1)
    if index < 0:
        raise Refused(400, "CONVERSATION_MESSAGE_NOT_FOUND", messageId=message_id, conversationId=conversation_id)
    copies = rows[:index + 1]
    fork_id = str(uuid.uuid4())
    stamp = common.now_iso()
    fork_title = f"Forked {(source.get('title') or '').strip() or 'conversation'}"[:MAX_TITLE]
    pinned_at = stamp if source.get("pinnedAt") else None
    row = {"conversationId": fork_id, "client": source.get("client") or "", "title": fork_title,
           "parentConversationId": conversation_id, "createdAt": stamp, "updatedAt": stamp,
           **({"projectId": source["projectId"]} if source.get("projectId") else {}),
           **({"pinnedAt": pinned_at} if pinned_at else {}),
           **common.space_fields(common.space_of(source))}
    storage.put_item(account_id, TABLE, row)
    new_ids = {m["messageId"]: str(uuid.uuid4()) for m in copies}
    parents = messages.Parents(copies)
    for message in copies:
        previous = (parents.of(message) or {}).get("messageId")
        messages.insert(storage, account_id, {**message, "messageId": new_ids[message["messageId"]],
                                              "conversationId": fork_id, "previousMessageId": new_ids.get(previous, ""),
                                              "forkedFromMessageId": message["messageId"]})
    return {"conversationId": fork_id, "title": fork_title, "parentConversationId": conversation_id,
            "projectId": source.get("projectId") or None, "pinnedAt": pinned_at, "createdAt": stamp,
            "updatedAt": stamp, "space": common.space_of(source)}


def _delete_messages(storage, account_id: str, conversation_id: str) -> None:
    for message in storage.conversation_messages(account_id, conversation_id):
        storage.delete_item(account_id, messages.TABLE, {"messageId": message["messageId"]})


def delete(storage, account_id: str, conversation_id: Optional[str]) -> dict:
    """DELETE /conversation/{id}: the conversation and its messages go, a tombstone stays for sync."""
    from items import coding_preferences

    row = _owned(storage, account_id, conversation_id, "CONVERSATION_DELETE_FORBIDDEN")
    _delete_messages(storage, account_id, conversation_id)
    coding_preferences.forget(storage, account_id, "chat", conversation_id)
    storage.delete_item(account_id, TABLE, {"conversationId": conversation_id})
    # Once more: a reply that ended meanwhile still found the row.
    _delete_messages(storage, account_id, conversation_id)
    common.tombstone(storage, account_id, TABLE, conversation_id, space=common.space_of(row))
    return common.STATUS_SUCCESS


def agent_space(storage, account_id: str, agent_id: Optional[str]) -> str:
    """The space a turn's agent runs in (AgentSpaces): build for a Code agent (category
    CODE or a Coding agent step), chat for any other and for no agent."""
    from graph import node_types

    if not agent_id:
        return common.SPACE_CHAT
    from ports import partition

    with partition.use(account_id):
        found = storage.graph_by_id(agent_id)
    if not found:
        return common.SPACE_CHAT
    record, nodes = found
    if record.get("category") == "CODE":
        return common.SPACE_BUILD
    coding = any(node_types.NODE_KINDS.get(n.get("nodeType")) == node_types.CODING for n in nodes or [])
    return common.SPACE_BUILD if coding else common.SPACE_CHAT
