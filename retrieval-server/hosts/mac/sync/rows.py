"""The item rows as the wire carries them (the proxy's BuildSyncService shapes),
both ways: a push built from the pending marks in the server's apply order
and under its caps, the server's answer taken back (requeues, refusals,
clamps), and a pull page applied with last writer wins by updatedAt, messages
insert-once, and a tombstone beating an edit on either side.

This builder's kinds: conversations (with their pins), messages, projects and
the tombstones of conversations and projects. A later builder adds a kind as
one more block in build_batch and apply_page; the engine applies the page's
other tables through its registered appliers.
"""
import datetime
import json
import logging
import re
from dataclasses import dataclass, field
from typing import Optional

from hosts.mac.sync import state as sync_state
from hosts.mac.sync.state import TOMBSTONE_WIRE, WIRE_TOMBSTONE, applying, key_of

logger = logging.getLogger(__name__)

MAC_CLIENT = "MAC_APP"
CONVERSATION = "Conversation"
MESSAGE = "Message"
PROJECT = "CustomerProjects"
TOMBSTONES = "ItemTombstones"
# The wire's table names to the storage table a refusal or a clamp names.
WIRE_TABLES = {"conversations": CONVERSATION, "pins": CONVERSATION, "messages": MESSAGE, "projects": PROJECT}
# Per-row refusals that keep the row pending: it goes again after the pull brings what it names.
REQUEUE_CODES = {"SYNC_UNKNOWN_PARENT", "SYNC_UNKNOWN_PART"}
PUSHED_ROLES = ("user", "assistant")
UUID_V4 = re.compile(r"^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$", re.I)
_PULLED_CONVERSATION_FIELDS = ("title", "projectId", "pinnedAt", "lastReadAt", "lastReplyAt", "agentId",
                               "parentConversationId", "client", "updatedAt")
_PULLED_MESSAGE_FIELDS = ("role", "text", "previousMessageId", "createdAt", "aiConfig", "activityJson", "toolCallsJson",
                          "toolResultsJson", "stopReason", "errorJson", "inputTokens", "outputTokens", "totalTokens",
                          "costUsd", "forkedFromMessageId", "instructionId", "instructionVersion", "client", "attachments")


@dataclass
class Batch:
    body: dict
    # (storage table, pk) of every row the body carries, marks to clear when the server takes it.
    pushed: list[tuple[str, str]] = field(default_factory=list)


def _size(row) -> int:
    return len(json.dumps(row, separators=(",", ":"), default=str)) + 1


def _text(value) -> Optional[str]:
    return value if isinstance(value, str) and value else None


def _list(value) -> list:
    return value if isinstance(value, list) else []


def _dicts(value) -> list[dict]:
    return [v for v in _list(value) if isinstance(v, dict)]


def _instant(value):
    """An ISO-8601 instant as the proxy and the apps stamp it (any fraction), for comparisons."""
    text = value if isinstance(value, str) else ""
    match = re.match(r"^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(\.\d+)?(Z|[+-]\d{2}:\d{2})?$", text)
    if not match:
        return None
    fraction = (match.group(2) or ".0")[:7]
    try:
        return datetime.datetime.fromisoformat(match.group(1) + fraction + (match.group(3) or "Z").replace("Z", "+00:00"))
    except ValueError:
        return None


def after(a, b) -> bool:
    """Whether instant `a` is later than `b` (isAfter); unreadable instants compare as text."""
    x, y = _instant(a), _instant(b)
    if x is None or y is None:
        return str(a or "") > str(b or "")
    return x > y


# --- push ----------------------------------------------------------------------
def conversation_row(row: dict) -> dict:
    out = {"id": row["conversationId"], "title": row.get("title"), "projectId": row.get("projectId") or None,
           "lastReadAt": row.get("lastReadAt"), "agentId": row.get("agentId") or None,
           "client": row.get("client") or MAC_CLIENT, "createdAt": row.get("createdAt"), "updatedAt": row.get("updatedAt")}
    if row.get("space") == "build":
        out["space"] = "build"
    return out


def message_row(row: dict) -> dict:
    out = {"id": row["messageId"], "conversationId": row.get("conversationId"), "role": row.get("role"),
           "text": row.get("text") or "", "previousMessageId": row.get("previousMessageId") or None,
           "createdAt": row.get("createdAt")}
    config = [c for c in _dicts(row.get("aiConfig")) if c.get("aiVendor")]
    if config:
        out["aiConfig"] = [{"aiVendor": c["aiVendor"], "model": c.get("model")} for c in config]
    if _text(row.get("activityJson")):
        out["activityJson"] = row["activityJson"]
    if _dicts(row.get("attachments")):
        out["attachments"] = [{"attachmentId": a.get("attachmentId"), "s3Key": a.get("s3Key"), "mediaType": a.get("mediaType"),
                               "filename": a.get("filename")} for a in _dicts(row["attachments"])]
    if _text(row.get("instructionId")):
        out["instructionId"] = row["instructionId"]
        out["instructionVersion"] = None if row.get("instructionVersion") in (None, "") else str(row["instructionVersion"])
    return out


def build_batch(storage, state: sync_state.SyncState, account: str, requeued: set, budget: int, max_rows: int) -> Optional[Batch]:
    """The next push: everything pending in the server's apply order (tombstones, projects,
    conversations with their pins, messages) under the row and byte caps; None when nothing waits.
    A mark whose row is gone, or whose row the server never takes, is cleared here."""
    batch = Batch({})
    stale: list[tuple[str, str]] = []
    used = 2

    def fits(row, rows: int) -> bool:
        nonlocal used
        size = _size(row)
        if rows > 0 and (used + size > budget or rows >= max_rows):
            return False
        used += size
        return True

    def pending(table: str) -> list[tuple[str, dict]]:
        found = []
        for pk in state.pending(account, table):
            if f"{table}:{pk}" in requeued:
                continue
            row = storage.get_item(account, table, key_of(table, pk))
            if row is None:
                stale.append((table, pk))
            else:
                found.append((pk, row))
        return found

    def add(name: str, table: str, pk: str, row: dict, rows: int) -> bool:
        if not fits(row, rows):
            return False
        batch.body.setdefault(name, []).append(row)
        batch.pushed.append((table, pk))
        return True

    rows = 0
    for pk, row in pending(TOMBSTONES):
        wire = TOMBSTONE_WIRE.get(row.get("table"))
        if not wire or not _text(row.get("itemId")):
            stale.append((TOMBSTONES, pk))
            continue
        if not add("tombstones", TOMBSTONES, pk, {"table": wire, "id": row["itemId"], "deletedAt": row.get("deletedAt")}, rows):
            break
        rows += 1
    rows = 0
    for pk, row in pending(PROJECT):
        sent = {"id": pk, "name": row.get("name") or "", "createdAt": row.get("createdAt"), "updatedAt": row.get("updatedAt")}
        if not add("projects", PROJECT, pk, sent, rows):
            break
        rows += 1
    rows = 0
    for pk, row in pending(CONVERSATION):
        sent = conversation_row(row)
        pin = {"id": pk, "pinnedAt": row.get("pinnedAt") or None, "updatedAt": row.get("updatedAt")}
        if not fits([sent, pin], rows):
            break
        batch.body.setdefault("conversations", []).append(sent)
        batch.body.setdefault("pins", []).append(pin)
        batch.pushed.append((CONVERSATION, pk))
        rows += 1
    rows = 0
    # A message after the one it follows, so a push never names a parent later in itself.
    messages = sorted(pending(MESSAGE), key=lambda e: (e[1].get("conversationId") or "", int(e[1].get("sequence") or 0),
                                                        e[1].get("createdAt") or "", e[0]))
    for pk, row in messages:
        if row.get("role") not in PUSHED_ROLES or not _text(row.get("conversationId")):
            stale.append((MESSAGE, pk))
            continue
        if not add("messages", MESSAGE, pk, message_row(row), rows):
            break
        rows += 1
    if stale:
        state.unmark(account, stale)
    return batch if batch.pushed else None


def _id_of(key: tuple[str, str]) -> str:
    table, pk = key
    return pk.split("#", 1)[1] if table == TOMBSTONES and "#" in pk else pk


def _rejected_key(batch: Batch, table: str, item_id: str) -> Optional[tuple[str, str]]:
    if table == "tombstones":
        return next((k for k in batch.pushed if k[0] == TOMBSTONES and _id_of(k) == item_id), None)
    storage_table = WIRE_TABLES.get(table)
    if storage_table is None or table == "pins":
        return None
    key = (storage_table, item_id)
    return key if key in batch.pushed else None


def bad_ids(batch: Batch, params: dict) -> list[tuple[str, str]]:
    """The rows a 400 SYNC_BAD_ID is about: the one it names, and any whose id isn't a UUIDv4."""
    named = params.get("id")
    return [k for k in batch.pushed if not UUID_V4.match(_id_of(k)) or _id_of(k) == named]


def accept(storage, state: sync_state.SyncState, account: str, batch: Batch, reply: dict, requeued: set, now: str) -> None:
    """A 200: a row refused for a parent the server lacks stays pending and goes after the pull;
    every other refusal is logged by code and lets its mark go; a clamped time is taken back
    into the row; then the marks of what the server took are cleared."""
    pushed = list(batch.pushed)
    for rejection in _dicts(reply.get("rejected")):
        table, item_id, code = str(rejection.get("table")), str(rejection.get("id")), str(rejection.get("code"))
        key = _rejected_key(batch, table, item_id)
        if code in REQUEUE_CODES and key is not None and key in pushed:
            pushed.remove(key)
            requeued.add(f"{key[0]}:{key[1]}")
            continue
        logger.info("sync row refused table=%s code=%s", table, code)
    with applying():
        for clamp in _dicts(reply.get("clamped")):
            table = WIRE_TABLES.get(str(clamp.get("table")))
            taken = _text(clamp.get("updatedAt"))
            if table and taken and isinstance(clamp.get("id"), str):
                storage.update_item(account, table, key_of(table, clamp["id"]), {"updatedAt": taken})
    state.unmark(account, pushed)
    state.set(account, last_push_at=now)


# --- pull ----------------------------------------------------------------------
def _tombstoned(storage, account: str, table: str, item_id: str) -> bool:
    return storage.get_item(account, TOMBSTONES, {"tombstoneKey": f"{table}#{item_id}"}) is not None


def apply_page(storage, state: sync_state.SyncState, account: str, page: dict) -> dict:
    """One pull page into the partition: last writer wins by updatedAt for projects,
    conversations and pins; messages insert-once; a tombstone deletes the row here whatever
    its time. Nothing written is left pending. Returns what was written, per table."""
    counts = {"projects": 0, "conversations": 0, "pins": 0, "messages": 0, "tombstones": 0}
    with applying():
        for project in _dicts(page.get("projects")):
            counts["projects"] += _apply_project(storage, state, account, project)
        for conversation in _dicts(page.get("conversations")):
            counts["conversations"] += _apply_conversation(storage, state, account, conversation)
        for pin in _dicts(page.get("pins")):
            counts["pins"] += _apply_pin(storage, account, pin)
        for message in _dicts(page.get("messages")):
            counts["messages"] += _apply_message(storage, account, message)
        for tombstone in _dicts(page.get("tombstones")):
            counts["tombstones"] += _apply_tombstone(storage, state, account, tombstone)
    return counts


def _apply_project(storage, state, account: str, pulled: dict) -> int:
    project_id, updated_at = _text(pulled.get("id")), _text(pulled.get("updatedAt"))
    if not project_id or not updated_at or _tombstoned(storage, account, PROJECT, project_id):
        return 0
    local = storage.get_item(account, PROJECT, {"projectId": project_id})
    fields = {"name": pulled.get("name") or "", "updatedAt": updated_at, "syncOrigin": "cloud"}
    if pulled.get("space") == "build":
        fields["space"] = "build"
    if local is None:
        storage.put_item(account, PROJECT, {"projectId": project_id, "createdAt": pulled.get("createdAt") or updated_at, **fields})
    elif after(updated_at, local.get("updatedAt")):
        storage.put_item(account, PROJECT, {**local, **fields})
    else:
        return 0
    state.unmark(account, [(PROJECT, project_id)])
    return 1


def _apply_conversation(storage, state, account: str, pulled: dict) -> int:
    conversation_id, updated_at = _text(pulled.get("id")), _text(pulled.get("updatedAt"))
    if not conversation_id or not updated_at or _tombstoned(storage, account, CONVERSATION, conversation_id):
        return 0
    local = storage.get_item(account, CONVERSATION, {"conversationId": conversation_id})
    fields = {name: pulled.get(name) for name in _PULLED_CONVERSATION_FIELDS}
    fields["syncOrigin"] = "cloud"
    if pulled.get("space") == "build":
        fields["space"] = "build"
    if local is None:
        storage.put_item(account, CONVERSATION, {"conversationId": conversation_id, "createdAt": pulled.get("createdAt") or updated_at,
                                                 **fields})
    elif after(updated_at, local.get("updatedAt")):
        storage.put_item(account, CONVERSATION, {**local, **fields})
    else:
        return 0
    state.unmark(account, [(CONVERSATION, conversation_id)])
    return 1


def _apply_pin(storage, account: str, pulled: dict) -> int:
    conversation_id = _text(pulled.get("id"))
    local = storage.get_item(account, CONVERSATION, {"conversationId": conversation_id}) if conversation_id else None
    pinned_at = pulled.get("pinnedAt") or None
    if local is None or not after(pulled.get("updatedAt"), local.get("updatedAt")) or (local.get("pinnedAt") or None) == pinned_at:
        return 0
    storage.update_item(account, CONVERSATION, {"conversationId": conversation_id}, {"pinnedAt": pinned_at})
    return 1


def _apply_message(storage, account: str, pulled: dict) -> int:
    message_id, conversation_id = _text(pulled.get("id")), _text(pulled.get("conversationId"))
    if not message_id or not conversation_id or storage.get_item(account, MESSAGE, {"messageId": message_id}) is not None:
        return 0
    sequence = pulled.get("sequence")
    if not isinstance(sequence, int):
        sequence = max((int(m.get("sequence") or 0) for m in storage.conversation_messages(account, conversation_id)), default=0) + 1
    item = {name: pulled.get(name) for name in _PULLED_MESSAGE_FIELDS if pulled.get(name) is not None}
    item.update({"messageId": message_id, "conversationId": conversation_id, "sequence": sequence,
                 "text": pulled.get("text") or "", "previousMessageId": pulled.get("previousMessageId") or "",
                 "aiConfig": _dicts(pulled.get("aiConfig")), "updatedAt": item.get("createdAt"), "syncOrigin": "cloud"})
    storage.put_item(account, MESSAGE, item)
    return 1


def _apply_tombstone(storage, state, account: str, pulled: dict) -> int:
    from items import common

    table, item_id, deleted_at = WIRE_TOMBSTONE.get(str(pulled.get("table"))), _text(pulled.get("id")), _text(pulled.get("deletedAt"))
    if table is None or not item_id:
        return 0
    local = storage.get_item(account, table, key_of(table, item_id))
    if local is None:
        return 0
    if table == CONVERSATION:
        for message in storage.conversation_messages(account, item_id):
            storage.delete_item(account, MESSAGE, {"messageId": message["messageId"]})
    storage.delete_item(account, table, key_of(table, item_id))
    if not _tombstoned(storage, account, table, item_id):
        common.tombstone(storage, account, table, item_id, deleted_at)
    state.unmark(account, [(table, item_id), (TOMBSTONES, f"{table}#{item_id}")])
    return 1
