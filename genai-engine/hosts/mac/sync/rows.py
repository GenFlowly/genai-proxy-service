"""The item rows as the wire carries them (the proxy's BuildSyncService shapes),
both ways: a push built from the pending marks in the server's apply order
and under its caps, the server's answer taken back (requeues, refusals,
clamps), and a pull page applied with last writer wins by updatedAt, messages
insert-once, and a tombstone beating an edit on either side.

This module's own kinds: conversations (with their pins), messages, projects and
every kind's tombstones; items.py adds the id-mapped kinds (parts, instructions,
agents), jobs.py the coding jobs, settings.py the connectors, Mac-run servers,
preferences and this Mac's macKeys, memory_ops.py the memory operations after
them, usage.py the usage deltas last. build_batch puts them in the server's apply
order; accept takes the server's answer back for all of them. Every conversation,
pin, project and tombstone carries its `space` (build or chat); a message's is
its conversation's.
"""
import datetime
import json
import logging
import re
from dataclasses import dataclass, field
from typing import Optional

from hosts.mac.sync import items, jobs, memory_ops, settings, usage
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
UNKNOWN_CONVERSATION = "SYNC_UNKNOWN_CONVERSATION"
PUSHED_ROLES = ("user", "assistant")
UUID_V4 = re.compile(r"^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$", re.I)
# A part's, an instruction's or a project's id once the server named it.
SERVER_ITEM_ID = re.compile(r"^((PRT|INS)-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|PRJ[0-9A-F]{12})$", re.I)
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
    # The id-mapped kind the batch carries alone (items.KINDS), else None.
    mapped: Optional[str] = None
    # The macKeys row the batch carries, as JSON, for the client to remember what it told the server.
    mac_keys: Optional[str] = None
    # Whether the batch carries connectors (Electron's key upload follows a run that pushed some).
    connectors: bool = False
    # The numbers of the usage deltas the batch carries (usage.py settles them on the reply).
    usage: list[int] = field(default_factory=list)
    # When every marked row was last written, read before the batch read the rows.
    marks: dict[tuple[str, str], int] = field(default_factory=dict)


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
def space_of(row: Optional[dict]) -> str:
    from items import common

    return common.space_of(row)


def conversation_row(row: dict) -> dict:
    return {"id": row["conversationId"], "title": row.get("title"), "projectId": row.get("projectId") or None,
            "lastReadAt": row.get("lastReadAt"), "agentId": row.get("agentId") or None,
            "client": row.get("client") or MAC_CLIENT, "createdAt": row.get("createdAt"), "updatedAt": row.get("updatedAt"),
            "space": space_of(row)}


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


def build_batch(storage, state: sync_state.SyncState, account: str, requeued: set, budget: int, max_rows: int,
                mac_keys: Optional[dict] = None) -> Optional[Batch]:
    """The next push: the first id-mapped kind with rows pending, alone (items.mapped_batch); else
    everything else pending in the server's apply order (tombstones, projects, conversations with
    their pins, messages, jobs, connectors, Mac-run servers, macKeys, preferences) under the row and
    byte caps; None when nothing waits. A mark whose row is gone is cleared here; a row that has no
    place on the wire is refused here."""
    batch = Batch({}, marks=state.marked(account))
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

    counted: dict[str, int] = {}

    def add(name: str, table: str, pk: str, row: dict, rows: Optional[int] = None) -> bool:
        count = counted.get(name, 0) if rows is None else rows
        if not fits(row, count):
            return False
        batch.body.setdefault(name, []).append(row)
        batch.pushed.append((table, pk))
        counted[name] = count + 1
        return True

    batch.mapped = items.mapped_batch(storage, state, account, requeued, add)
    if batch.mapped is not None:
        return batch
    # Whether everything a preference may name went in this push or is up already.
    named = not any(key.startswith(f"{CONVERSATION}:") for key in requeued)
    rows = 0
    for pk, row in pending(TOMBSTONES):
        wire = TOMBSTONE_WIRE.get(row.get("table"))
        if not wire or not _text(row.get("itemId")):
            stale.append((TOMBSTONES, pk))
            continue
        sent = {"table": wire, "id": row["itemId"], "deletedAt": row.get("deletedAt")}
        if wire in ("conversations", "projects"):
            sent["space"] = space_of(row)
        if not add("tombstones", TOMBSTONES, pk, sent, rows):
            break
        rows += 1
    rows = 0
    for pk, row in pending(PROJECT):
        sent = {"id": pk, "name": row.get("name") or "", "createdAt": row.get("createdAt"), "updatedAt": row.get("updatedAt"),
                "space": space_of(row)}
        if not add("projects", PROJECT, pk, sent, rows):
            named = False
            break
        rows += 1
    rows = 0
    for pk, row in pending(CONVERSATION):
        sent = conversation_row(row)
        pin = {"id": pk, "pinnedAt": row.get("pinnedAt") or None, "updatedAt": row.get("updatedAt"), "space": sent["space"]}
        if not fits([sent, pin], rows):
            named = False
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
            state.refuse(account, [(MESSAGE, pk)], sync_state.NO_PLACE)
            continue
        if not add("messages", MESSAGE, pk, message_row(row), rows):
            break
        rows += 1
    jobs.add_jobs(storage, state, account, requeued, fits, batch.body, batch.pushed, max_rows)
    before = len(batch.pushed)
    batch.mac_keys = settings.add_settings(storage, state, account, requeued, fits, batch.body, batch.pushed, named, mac_keys)
    batch.connectors = any(table == settings.CONNECTORS for table, _ in batch.pushed[before:])
    memory_ops.add_ops(storage, state, account, fits, batch.body, batch.pushed, max_rows)
    batch.usage = usage.add_usage(storage, state, account, fits, batch.body, max_rows)
    if stale:
        state.unmark(account, stale)
    return batch if batch.pushed or batch.mac_keys or batch.usage else None


def _id_of(key: tuple[str, str]) -> str:
    table, pk = key
    return pk.split("#", 1)[1] if table == TOMBSTONES and "#" in pk else pk


def _rejected_key(batch: Batch, table: str, item_id: str) -> Optional[tuple[str, str]]:
    if table == "tombstones":
        return next((k for k in batch.pushed if k[0] == TOMBSTONES and _id_of(k) == item_id), None)
    storage_table = (WIRE_TABLES.get(table) or items.TABLE.get(items.KIND_OF_BODY.get(table, "")) or settings.TABLE_OF_WIRE.get(table)
                     or (memory_ops.TABLE if table == memory_ops.WIRE else None))
    if storage_table is None:
        return None
    key = (storage_table, item_id)
    return key if key in batch.pushed else None


def bad_ids(batch: Batch, params: dict) -> list[tuple[str, str]]:
    """The rows a 400 SYNC_BAD_ID is about: the one it names, and any whose id isn't one the Mac makes."""
    named = params.get("id")

    def bad(key: tuple[str, str]) -> bool:
        table, item_id = key[0], _id_of(key)
        if item_id == named:
            return True
        if table in sync_state.SETTINGS_TABLES or table in sync_state.JOB_TABLES or table == memory_ops.TABLE:
            return False
        return not (UUID_V4.match(item_id) or SERVER_ITEM_ID.match(item_id) or item_id.startswith("bundled:"))

    return [k for k in batch.pushed if bad(k)]


def _written_since(state: sync_state.SyncState, account: str, batch: Batch) -> set[tuple[str, str]]:
    """The rows written again here after the batch read them: what the server said is about the row as it was."""
    return {key for key, at in state.marked(account).items() if batch.marks.get(key) != at}


def refuse(storage, state: sync_state.SyncState, account: str, batch: Batch, refused: dict[tuple[str, str], str]) -> None:
    """Rows the server won't take as they are, by code; one written again since waits for the next push."""
    since = _written_since(state, account, batch)
    with applying():
        memory_ops.settle(storage, state, account, [(pk, code) for (table, pk), code in refused.items() if table == memory_ops.TABLE])
        _mark_refused(state, account, refused, since)


def _mark_refused(state: sync_state.SyncState, account: str, refused: dict[tuple[str, str], str], since: set) -> None:
    for key, code in refused.items():
        if key[0] != memory_ops.TABLE and key not in since:
            state.refuse(account, [key], code)


def accept(storage, state: sync_state.SyncState, account: str, batch: Batch, reply: dict, requeued: set, now: str) -> None:
    """A 200: a row refused for a parent the server lacks stays pending and goes after the pull, a
    chat's messages and preference with their chat; a refused tombstone of a part or instruction
    restores the item; a job's events gap re-marks them; every other refusal is logged by code and
    keeps the row's mark, refused. Then, in one transaction, the id maps rewrite the local rows, the
    server's connector names and clamped times are taken, the memory operations the server saw are
    marked pushed, and the marks of what the server took are cleared, but for a row written again
    since the batch read it."""
    waiting: set[tuple[str, str]] = set()
    restore: list[tuple[str, str]] = []
    gaps: list[tuple[str, int]] = []
    refused: dict[tuple[str, str], str] = {}
    for rejection in _dicts(reply.get("rejected")):
        table, item_id, code = str(rejection.get("table")), str(rejection.get("id")), str(rejection.get("code"))
        if table == usage.WIRE:
            continue
        if table == settings.MAC_KEYS:
            logger.info("sync mac keys refused code=%s", code)
            continue
        if table == jobs.WIRE:
            keys = [k for k in batch.pushed if jobs.of_job(k, item_id)]
            if code == jobs.GAP and keys:
                waiting.update(k for k in keys if k[0] != jobs.RECORDS)
                expected = rejection.get("params", {}).get("expectedSeq") if isinstance(rejection.get("params"), dict) else None
                if str(expected).isdigit():
                    gaps.append((item_id, int(expected)))
                continue
        else:
            key = _rejected_key(batch, table, item_id)
            kind = items.KIND_OF_TABLE.get(key[1].split("#", 1)[0]) if key and key[0] == TOMBSTONES else None
            if kind in (items.PART, items.INSTRUCTION):
                logger.info("sync tombstone refused table=%s code=%s", items.TABLE[kind], code)
                restore.append((kind, item_id))
                continue
            if key in waiting:
                continue
            if key is not None and (code in REQUEUE_CODES or _waits_for_chat(storage, account, key, code, requeued)):
                waiting.add(key)
                requeued.add(f"{key[0]}:{key[1]}")
                continue
            storage_table = settings.TABLE_OF_WIRE.get(table)
            keys = [key] if key else []
            if storage_table is not None:
                keys = [k for k in settings.rows_of_refusal(storage, account, storage_table, item_id) if k in batch.pushed]
        logger.info("sync row %s table=%s code=%s", "forbidden" if code == "SYNC_FORBIDDEN" else "refused", table, code)
        # A refusal of nothing the batch carried: what of it is in the cloud isn't known.
        refused.update(dict.fromkeys(keys or [(sync_state.UNKNOWN, f"{table}:{item_id}")], code))
    refused = {k: code for k, code in refused.items() if k not in waiting}
    taken = [k for k in batch.pushed if k not in waiting and k not in refused]
    maps = {kind: {k: v for k, v in reply[items.IDS[kind]].items() if isinstance(v, str)}
            for kind in items.KINDS if isinstance(reply.get(items.IDS[kind]), dict)}
    connector_ids = {k: v for k, v in reply.get("connectorIds", {}).items() if isinstance(v, str)} if isinstance(reply.get("connectorIds"), dict) else {}

    def settle(_conn):
        with applying():
            since = _written_since(state, account, batch)
            _mark_refused(state, account, refused, since)
            memory_ops.settle(storage, state, account, [(pk, refused.get((table, pk))) for table, pk in batch.pushed if table == memory_ops.TABLE])
            settled = [k for k in taken if k not in since]
            state.unmark(account, settled + [k for k in _helpers_of(storage, account, settled) if k not in since])
            if any(table == CONVERSATION for table, _ in taken):
                state.retry(account, MESSAGE, UNKNOWN_CONVERSATION)
            for kind in items.KINDS:
                if maps.get(kind):
                    items.rewrite_ids(storage, state, account, kind, maps[kind])
                    logger.info("sync %ss mapped count=%s", kind, len(maps[kind]))
                    for old, new in maps[kind].items():
                        if (items.TABLE[kind], old) in since:
                            state.mark(account, items.TABLE[kind], new)
            if connector_ids:
                settings.rename_connectors(storage, state, account, connector_ids)
                logger.info("sync connectors renamed count=%s", len(connector_ids))
                for old, new in connector_ids.items():
                    if (settings.CONNECTORS, old) in since:
                        state.mark(account, settings.CONNECTORS, new)
            for clamp in _dicts(reply.get("clamped")):
                _apply_clamp(storage, account, clamp, maps, connector_ids)
            for kind, item_id in restore:
                items.restore_deleted(storage, state, account, kind, item_id)
            for job_id, expected in gaps:
                jobs.events_gap(storage, state, account, job_id, expected)
            usage.accept(state, account, batch.usage, reply)
            state.set(account, last_push_at=now)

    storage.db.write(settle)


def _waits_for_chat(storage, account: str, key: tuple[str, str], code: str, requeued: set) -> bool:
    """A message or a preference refused because its chat isn't there yet, and the chat itself waits."""
    if key[0] == MESSAGE and code == UNKNOWN_CONVERSATION:
        chat = (storage.get_item(account, MESSAGE, {"messageId": key[1]}) or {}).get("conversationId")
    elif key[0] == settings.PREFERENCES and code == settings.WAITS_FOR_CHAT and key[1].startswith("chat#"):
        chat = key[1].split("#", 1)[1]
    else:
        return False
    return f"{CONVERSATION}:{chat}" in requeued


def _helpers_of(storage, account: str, taken: list[tuple[str, str]]) -> list[tuple[str, str]]:
    """The helpers the taken agents list: each went up inside its agent's spec."""
    from items import helpers

    found = []
    for table, graph_id in taken:
        if table == items.TABLE[items.AGENT]:
            nodes = (storage.get_item(account, table, {"graphId": graph_id}) or {}).get("nodes")
            found += [(sync_state.HELPERS_TABLE, helper_id) for node in _dicts(nodes) for helper_id in helpers.helper_ids_of(node.get("config"))]
    return found


def _apply_clamp(storage, account: str, clamp: dict, maps: dict, connector_ids: dict) -> None:
    """A row the server took with a time of its own: the row takes it. A part's or instruction's
    (the server made a version in this push, a pinned block clamped) is set a millisecond before,
    so the next pull's copy wins."""
    table, taken, item_id = str(clamp.get("table")), _text(clamp.get("updatedAt")), clamp.get("id")
    if not taken or not isinstance(item_id, str):
        return
    kind = items.KIND_OF_BODY.get(table)
    if kind is not None:
        item_id = maps.get(kind, {}).get(item_id, item_id)
        row = items._latest(storage, account, kind, item_id)
        if row is None:
            return
        if kind != items.AGENT:
            instant = _instant(taken)
            taken = sync_state.iso(instant.timestamp() - 0.001) if instant else taken
        storage.put_item(account, items.TABLE[kind], {**row, "updatedAt": taken})
        return
    storage_table = settings.TABLE_OF_WIRE.get(table)
    if storage_table is not None:
        settings.clamp(storage, account, storage_table, connector_ids.get(item_id, item_id), taken)
        return
    storage_table = WIRE_TABLES.get(table)
    if storage_table and storage_table != MESSAGE:
        row = storage.get_item(account, storage_table, key_of(storage_table, item_id))
        if row is not None:
            storage.put_item(account, storage_table, {**row, "updatedAt": taken})


# --- pull ----------------------------------------------------------------------
def _spaced(row: dict, pulled: dict) -> dict:
    """The row in the space the server says: `build` written, chat (the default) as no `space` at all."""
    row = {k: v for k, v in row.items() if k != "space"}
    if pulled.get("space") == "build":
        row["space"] = "build"
    return row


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
    if local is None:
        storage.put_item(account, PROJECT, _spaced({"projectId": project_id, "createdAt": pulled.get("createdAt") or updated_at, **fields}, pulled))
    elif after(updated_at, local.get("updatedAt")):
        storage.put_item(account, PROJECT, _spaced({**local, **fields}, pulled))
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
    if local is None:
        storage.put_item(account, CONVERSATION, _spaced({"conversationId": conversation_id, "createdAt": pulled.get("createdAt") or updated_at,
                                                         **fields}, pulled))
    elif after(updated_at, local.get("updatedAt")):
        storage.put_item(account, CONVERSATION, _spaced({**local, **fields}, pulled))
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
