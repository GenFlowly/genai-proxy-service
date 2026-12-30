"""The item rows as the wire carries them (the proxy's BuildSyncService shapes),
both ways: a push built from the pending marks in the server's apply order
and under its caps, the server's answer taken back (requeues, refusals,
clamps), and a pull page applied with last writer wins by updatedAt, for a
conversation thing by thing, messages insert-once, and a tombstone beating an
edit on either side.

This module's own kinds: conversations (with their pins), messages, projects and
every kind's tombstones; items.py adds the id-mapped kinds (parts, instructions,
agents), jobs.py the coding jobs, settings.py the connectors, Mac-run servers,
preferences and this Mac's macKeys, memory_ops.py the memory operations after
them, usage.py the usage deltas last. build_batch puts them in the server's apply
order; accept takes the server's answer back for all of them. Every conversation,
pin, project and tombstone carries its `space` (build or chat); a message's is
its conversation's.

A conversation is changed on both sides all the time: opening it on the website
is a change there too. So it keeps what the cloud has of it (CLOUD_COPY), and a
change to one the cloud has goes up after the run's pull, which brings what
changed there and leaves what only changed here. What differs then goes, with the
time of the push: the server drops a row that isn't later than its own.
"""
import datetime
import json
import logging
import re
from dataclasses import dataclass, field
from typing import Optional

from hosts.mac.sync import gaps, items, jobs, memory_ops, settings, usage
from hosts.mac.sync import state as sync_state
from hosts.mac.sync.state import TOMBSTONE_WIRE, WIRE_TOMBSTONE, applying, key_of
from ports.storage import TABLE_KEYS

logger = logging.getLogger(__name__)

MAC_CLIENT = "MAC_APP"
CONVERSATION = "Conversation"
MESSAGE = "Message"
PROJECT = "CustomerProjects"
TOMBSTONES = "ItemTombstones"
# The wire's table names to the storage table a refusal or a clamp names.
WIRE_TABLES = {"conversations": CONVERSATION, "pins": CONVERSATION, "messages": MESSAGE, "projects": PROJECT}
# Refusals the run's pull may put right: it can bring what became of the row it names (a part that was deleted there).
AFTER_PULL_CODES = {"SYNC_UNKNOWN_PARENT", "SYNC_UNKNOWN_PART"}
# Other commits to the item kept overtaking this one there: nothing is wrong with the row. Our API says so of a part's, an
# instruction's or an agent's edit with the second, which of a message means that its parent is missing (UA-858).
OVERTAKEN, OVERTAKEN_EDIT = "VERSION_DRAFT_CHANGED", "SYNC_UNKNOWN_PARENT"
PUSHED_ROLES = ("user", "assistant")
UUID_V4 = re.compile(r"^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$", re.I)
# A part's, an instruction's or a project's id once the server named it.
SERVER_ITEM_ID = re.compile(r"^((PRT|INS)-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|PRJ[0-9A-F]{12})$", re.I)
# Fields a table's row has that no one edits by hand, or that no push carries: one written alone holds nothing against the cloud's copy.
NOT_EDITED = {CONVERSATION: {"lastReadAt", "pendingRuns", "vendors"}}
# The tables whose rows the cloud takes by time, and gives back: one written again while a push carried it goes after the pull.
_HELD = (CONVERSATION, PROJECT, *items.KIND_OF_TABLE, *sync_state.SETTINGS_TABLES)
# On a conversation's row: what the cloud has of it, as the last pull brought it or the last push left it, with the two times the server
# compares. On an instruction's version: what the cloud's said when this one was found the later.
CLOUD_COPY = "cloudCopy"
# What a person changes of a conversation, its pin aside, and what each side only ever moves on.
_CHANGED_FIELDS = ("title", "projectId", "agentId")
_TIME_FIELDS = ("lastReadAt", "lastReplyAt")
_PULLED_CONVERSATION_FIELDS = (*_CHANGED_FIELDS, *_TIME_FIELDS, "pinnedAt", "parentConversationId", "client")
_UNSEEN = object()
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
    # What the cloud has of each conversation once it took the batch (CLOUD_COPY).
    copies: dict[str, dict] = field(default_factory=dict)
    # Whether the run has pulled: nothing the cloud lacks comes any more before the next one.
    pulled: bool = False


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


def just_after(stamp: str) -> str:
    from items import common

    return common.just_after(stamp)


def later_of(a, b):
    return a if after(a, b) else b


def kept_here(storage, state: sync_state.SyncState, account: str, table: str, pk: str, row: Optional[dict], updated_at: str,
              began: int) -> Optional[dict]:
    """The row as it stays when the pull brings the cloud's copy of `updated_at` for one written here
    after the run began: as it is, with a time the cloud takes it by. None: the cloud's copy may win."""
    if row is None or not state.written_since(account, table, pk, began):
        return None
    return kept(storage, account, table, row, updated_at)


def kept(storage, account: str, table: str, row: dict, updated_at: str) -> dict:
    """The row as it is, later than the cloud's copy of `updated_at`."""
    if not after(row.get("updatedAt"), updated_at):
        row = {**row, "updatedAt": just_after(updated_at)}
        with applying():
            storage.put_item(account, table, row)
    return row


# --- push ----------------------------------------------------------------------
def space_of(row: Optional[dict]) -> str:
    from items import common

    return common.space_of(row)


def conversation_row(row: dict) -> dict:
    return {"id": row["conversationId"], "title": row.get("title"), "projectId": row.get("projectId") or None,
            "lastReadAt": row.get("lastReadAt"), "agentId": row.get("agentId") or None,
            "client": row.get("client") or MAC_CLIENT, "createdAt": row.get("createdAt"), "updatedAt": row.get("updatedAt"),
            "space": space_of(row)}


def _due(row: dict, edited: bool) -> tuple[bool, bool]:
    """Whether the conversation, and its pin, differ from what the cloud has. That it was only opened
    here isn't one to send: on the website that moves nothing, but a push would move the chat up."""
    copy = row.get(CLOUD_COPY)
    if copy is None:
        return True, True
    changed = any((row.get(name) or None) != copy.get(name) for name in _CHANGED_FIELDS)
    return changed or (edited and after(row.get("lastReadAt"), copy.get("lastReadAt"))), (row.get("pinnedAt") or None) != copy.get("pinnedAt")


def _to_send(row: dict, now: str, edited: bool) -> tuple[Optional[dict], Optional[dict], dict]:
    """What a push carries of a conversation: its row and its pin, each None when the cloud has it so,
    and the CLOUD_COPY it leaves. A new one goes up at the time it has here, which orders it there."""
    copy = row.get(CLOUD_COPY) or {}
    sent = conversation_row(row)
    pin = {"id": sent["id"], "pinnedAt": row.get("pinnedAt") or None, "updatedAt": sent["updatedAt"], "space": sent["space"]}
    if copy:
        sent["updatedAt"], pin["updatedAt"] = (later_of(now, just_after(copy[at])) if copy.get(at) else now for at in ("updatedAt", "pinUpdatedAt"))
    row_due, pin_due = _due(row, edited)
    left = {**copy, **({name: sent[name] or None for name in (*_CHANGED_FIELDS, "lastReadAt", "updatedAt")} if row_due else {}),
            **({"pinnedAt": pin["pinnedAt"], "pinUpdatedAt": pin["updatedAt"]} if pin_due else {})}
    return sent if row_due else None, pin if pin_due else None, left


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
                now: str, pulled: bool, mac_keys: Optional[dict] = None) -> Optional[Batch]:
    """The next push: the first id-mapped kind with rows pending, alone (items.mapped_batch); else
    everything else pending in the server's apply order (tombstones, projects, conversations with
    their pins, messages, jobs, connectors, Mac-run servers, macKeys, preferences) under the row and
    byte caps; None when nothing waits. Until the run has `pulled`, a change to a conversation the
    cloud has waits for that. A mark whose row is gone is cleared here; a row that has no place on the
    wire is refused here."""
    batch = Batch({}, marks=state.marked(account), pulled=pulled)
    stale: list[tuple[str, str]] = []
    after_pull: list[tuple[str, str]] = []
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

    batch.mapped = items.mapped_batch(storage, state, account, requeued, add, batch.marks)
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
        sent, pin, left = _to_send(row, now, batch.marks.get((CONVERSATION, pk)) != sync_state.NO_EDIT)
        if sent is None and pin is None:
            stale.append((CONVERSATION, pk))
            continue
        if CLOUD_COPY in row and not pulled:
            after_pull.append((CONVERSATION, pk))
            continue
        if not fits([sent, pin], rows):
            named = False
            break
        for table, part in (("conversations", sent), ("pins", pin)):
            if part is not None:
                batch.body.setdefault(table, []).append(part)
        batch.pushed.append((CONVERSATION, pk))
        batch.copies[pk] = left
        rows += 1
    rows = 0
    # A message after the one it follows, so a push never names a parent later in itself.
    messages = sorted(pending(MESSAGE), key=lambda e: (e[1].get("conversationId") or "", int(e[1].get("sequence") or 0),
                                                        e[1].get("createdAt") or "", e[0]))
    for pk, row in messages:
        if row.get("role") not in PUSHED_ROLES or not _text(row.get("conversationId")):
            state.refuse(account, [(MESSAGE, pk)], sync_state.NO_PLACE, batch.marks)
            continue
        if not add("messages", MESSAGE, pk, message_row(row), rows):
            break
        rows += 1
    jobs.add_jobs(storage, state, account, requeued, fits, batch.body, batch.pushed, max_rows, batch.marks)
    before = len(batch.pushed)
    batch.mac_keys = settings.add_settings(storage, state, account, requeued, fits, batch.body, batch.pushed, named, mac_keys, batch.marks)
    batch.connectors = any(table == settings.CONNECTORS for table, _ in batch.pushed[before:])
    memory_ops.add_ops(storage, state, account, fits, batch.body, batch.pushed, max_rows)
    batch.usage = usage.add_usage(storage, state, account, fits, batch.body, max_rows)
    if stale:
        state.unmark(account, stale, batch.marks)
    if after_pull:
        state.hold(account, after_pull)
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


def _parts_of(storage, account: str, _pk: str, row: dict) -> list[tuple[str, str]]:
    from items import instructions

    return [(items.TABLE[items.PART], block["partId"]) for block in _dicts(instructions.content_of(instructions.snapshot_of(row)))
            if block.get("type") == "part" and _text(block.get("partId"))]


def _instructions_of(storage, account: str, _pk: str, row: dict) -> list[tuple[str, str]]:
    configs = [json.loads(c) if isinstance(c, str) and c else c for c in (node.get("config") for node in _dicts(row.get("nodes")))]
    return [(items.TABLE[items.INSTRUCTION], c["instruction_id"]) for c in configs if isinstance(c, dict) and _text(c.get("instruction_id"))]


def _servers_of(storage, account: str, _pk: str, row: dict) -> list[tuple[str, str]]:
    return [key for ref in _dicts(row.get("mcpServers")) for key in (
        settings.rows_of_refusal(storage, account, settings.CONNECTORS, ref.get("id")) if ref.get("kind") == "connector"
        else [(settings.SERVERS, ref.get("id"))])]


def _named(table: str, field_name: str):
    return lambda storage, account, pk, row: [(table, row[field_name])] if _text(row.get(field_name)) else []


def _preference_of(table: str):
    return lambda storage, account, pk, row: [(table, pk.partition("#")[2])]


# The refusals for want of another row, by code: which of the rows it names a refused one may be waiting for.
WANTING = {
    "SYNC_UNKNOWN_PARENT": _named(MESSAGE, "previousMessageId"),
    "SYNC_UNKNOWN_CONVERSATION": _named(CONVERSATION, "conversationId"),
    "SYNC_UNKNOWN_AGENT": _named(items.TABLE[items.AGENT], "agentId"),
    "SYNC_UNKNOWN_PART": _parts_of,
    "SYNC_AGENT_INVALID": _instructions_of,
    "CONVERSATION_NOT_FOUND": _preference_of(CONVERSATION),
    "PROJECT_NOT_FOUND": _preference_of(PROJECT),
    "AGENT_GRAPH_NOT_FOUND": _preference_of(items.TABLE[items.AGENT]),
    "CODING_MCP_SERVER_NOT_FOUND": _servers_of,
}


def _wanted(storage, account: str, key: tuple[str, str], code: str) -> list[tuple[str, str]]:
    """The rows one refused with this code names, any of which the cloud may lack; none for a refusal of the row itself."""
    table, pk = key
    if code not in WANTING or table not in TABLE_KEYS:
        return []
    kind = items.KIND_OF_TABLE.get(table)
    row = items._latest(storage, account, kind, pk) if kind else storage.get_item(account, table, key_of(table, pk))
    return [] if row is None else [named for named in WANTING[code](storage, account, pk, row) if named != key]


def _goes_again(storage, state: sync_state.SyncState, account: str, batch: Batch, wanting: dict[tuple[str, str], str],
                waiting: set, refused: dict) -> set[tuple[str, str]]:
    """Those of the rows refused for want of another that go up again as they are: behind one that waits
    to go up itself; and once more after the run's pull, where that may help. One that names a row
    refused for good doesn't: the cloud has neither, until that one changes (_let_go)."""
    again: set[tuple[str, str]] = set()
    sent = set(batch.pushed)
    # What a row names is before it in a push.
    for key in batch.pushed:
        if key not in wanting:
            continue
        named = _wanted(storage, account, key, wanting[key])
        behind = any(n in waiting or n in again or (n not in sent and state.is_pending(account, *n)) for n in named)
        for_good = any(n in refused or (n in wanting and n not in again) or state.is_refused(account, *n) for n in named)
        if behind or (wanting[key] in AFTER_PULL_CODES and not batch.pulled and not for_good):
            again.add(key)
    return again


def _let_go(storage, state: sync_state.SyncState, account: str, arrived: set[tuple[str, str]]) -> int:
    """The cloud has these now: a row refused for want of one of them goes up again, and so does what
    was refused for want of that; not yet while another row it names is refused. Returns how many do."""
    refused = state.refused(account)
    names = {key: _wanted(storage, account, key, code) for key, code in refused.items()}
    behind: dict[tuple[str, str], list[tuple[str, str]]] = {}
    for key, named in names.items():
        for one in named:
            behind.setdefault(one, []).append(key)
    due, free = list(arrived), set()
    while due:
        for key in behind.get(due.pop(), []):
            if key not in free and all(one in arrived or one in free or one not in refused for one in names[key]):
                free.add(key)
                due.append(key)
    if free:
        state.retry(account, free)
    return len(free)


def page_brought(storage, state: sync_state.SyncState, account: str, page: dict) -> int:
    """A pull page shows what the cloud has, from wherever it came, its settings among it, which are in the
    store by now: how many rows go up again for it."""
    tables = {**WIRE_TABLES, **{items.BODY[kind]: items.TABLE[kind] for kind in items.KINDS}}
    arrived = {(table, row["id"]) for name, table in tables.items() for row in _dicts(page.get(name))
               if _text(row.get("id")) and not row.get("deletedAt")}
    snapshot = page["settings"] if isinstance(page.get("settings"), dict) else {}
    for table in (settings.CONNECTORS, settings.SERVERS):
        for row in _dicts(snapshot.get(settings.WIRE[table])):
            if _text(row.get("id")):
                arrived.update(settings.rows_of_refusal(storage, account, table, row["id"]))
    return _let_go(storage, state, account, arrived)


def unanswered(state: sync_state.SyncState, account: str, batch: Batch) -> None:
    """The push got no answer, so the server may have taken it. Its parts, instructions and agents have a
    time of the server's own then: one written again since goes after the pull that brings it. Every
    other row goes by this Mac's time and is pushed again as it is."""
    def settle(_conn):
        # In one write: a change made meanwhile is either seen here, or waits by itself (SyncState.mark).
        since = _written_since(state, account, batch)
        timed = [k for k in batch.pushed if k[0] in items.KIND_OF_TABLE]
        state.went(account, timed)
        state.hold(account, [k for k in timed if k in since])

    state.db.write(settle)


def refuse(storage, state: sync_state.SyncState, account: str, batch: Batch, refused: dict[tuple[str, str], str]) -> None:
    """Rows the server won't take as they are, by code; one written again since waits for the next push."""
    def settle(_conn):
        with applying():
            memory_ops.settle(storage, state, account, [(pk, code) for (table, pk), code in refused.items() if table == memory_ops.TABLE])
            _mark_refused(state, account, batch, refused)

    storage.db.write(settle)


def _mark_refused(state: sync_state.SyncState, account: str, batch: Batch, refused: dict[tuple[str, str], str]) -> None:
    """A row's mark, only as the batch read it: written again or deleted since, it is not what was refused."""
    for key, code in refused.items():
        if key[0] != memory_ops.TABLE:
            state.refuse(account, [key], code, None if key[0] == sync_state.UNKNOWN else batch.marks)


def accept(storage, state: sync_state.SyncState, account: str, batch: Batch, reply: dict, requeued: set, now: str) -> None:
    """A 200: a row refused for want of another goes again with that one, or once after the pull, else
    stays refused until that one is in the cloud; and one other commits overtook there goes again a
    limited number of times, a deletion with every run: it can't be made a second time here, and the
    cloud has nothing against it. Any other refused tombstone of a part or instruction restores the
    item; a job's events gap re-marks them; every other refusal is logged by code and keeps the row's
    mark, refused. Then, in one transaction, the id maps rewrite the local rows, the server's connector
    names and clamped times are taken, the memory operations the server saw are marked pushed, and the
    marks of what the server took are cleared. A row written again since the
    batch read it keeps its mark, its time and the id this Mac gave it: it goes up after the pull, and
    the answer to that push names it."""
    waiting: set[tuple[str, str]] = set()
    restore: list[tuple[str, str]] = []
    gaps: list[tuple[str, int]] = []
    refused: dict[tuple[str, str], str] = {}
    # Refused for want of another row: which of them go again is known once every refusal is.
    wanting: dict[tuple[str, str], str] = {}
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
            overtaken = key is not None and (code == OVERTAKEN or (code == OVERTAKEN_EDIT and key[0] in items.KIND_OF_TABLE))
            if overtaken and (key[0] == TOMBSTONES or state.once_more(account, *key)):
                waiting.add(key)
                requeued.add(f"{key[0]}:{key[1]}")
                continue
            kind = items.KIND_OF_TABLE.get(key[1].split("#", 1)[0]) if key and key[0] == TOMBSTONES else None
            if kind in (items.PART, items.INSTRUCTION):
                logger.info("sync tombstone refused table=%s code=%s", items.TABLE[kind], code)
                restore.append((kind, item_id))
                continue
            if key in waiting or key in wanting:
                continue
            if key is not None and code in WANTING and key not in refused:
                wanting[key] = code
                continue
            storage_table = settings.TABLE_OF_WIRE.get(table)
            keys = [key] if key else []
            if storage_table is not None:
                keys = [k for k in settings.rows_of_refusal(storage, account, storage_table, item_id) if k in batch.pushed]
        logger.info("sync row %s table=%s code=%s", "forbidden" if code == "SYNC_FORBIDDEN" else "refused", table, code)
        # A refusal of nothing the batch carried: what of it is in the cloud isn't known.
        for refusal in keys or [(sync_state.UNKNOWN, f"{table}:{item_id}")]:
            # A conversation comes before its pin, which is refused for want of it.
            refused.setdefault(refusal, code)
    again = _goes_again(storage, state, account, batch, wanting, waiting, refused)
    waiting |= again
    requeued.update(f"{table}:{pk}" for table, pk in again)
    for key, code in wanting.items():
        if key not in again:
            logger.info("sync row refused table=%s code=%s", key[0], code)
            refused[key] = code
    refused = {k: code for k, code in refused.items() if k not in waiting}
    taken = [k for k in batch.pushed if k not in waiting and k not in refused]
    maps = {kind: {k: v for k, v in reply[items.IDS[kind]].items() if isinstance(v, str)}
            for kind in items.KINDS if isinstance(reply.get(items.IDS[kind]), dict)}
    connector_ids = {k: v for k, v in reply.get("connectorIds", {}).items() if isinstance(v, str)} if isinstance(reply.get("connectorIds"), dict) else {}

    def settle(_conn):
        with applying():
            since = _written_since(state, account, batch)
            _mark_refused(state, account, batch, refused)
            memory_ops.settle(storage, state, account, [(pk, refused.get((table, pk))) for table, pk in batch.pushed if table == memory_ops.TABLE])
            settled = [k for k in taken if k not in since]
            state.unmark(account, settled + [k for k in _helpers_of(storage, account, settled) if k not in since])
            # An instruction sent back is later than the last edit there, but not than what a part's change made of it since.
            sent_back = [k for k in waiting if k[0] == items.TABLE[items.INSTRUCTION] and SERVER_ITEM_ID.match(k[1])]
            state.hold(account, [k for k in taken if k in since and k[0] in _HELD] + sent_back)
            for kind in items.KINDS:
                named = {old: new for old, new in maps.get(kind, {}).items() if (items.TABLE[kind], old) not in since}
                if named:
                    items.rewrite_ids(storage, state, account, kind, named)
                    logger.info("sync %ss mapped count=%s", kind, len(named))
            state.went(account, [(table, maps.get(items.KIND_OF_TABLE[table], {}).get(pk, pk)) for table, pk in settled if table in items.KIND_OF_TABLE])
            if connector_ids:
                settings.rename_connectors(storage, state, account, connector_ids)
                logger.info("sync connectors renamed count=%s", len(connector_ids))
            for pk, copy in batch.copies.items():
                if (CONVERSATION, pk) not in waiting and (CONVERSATION, pk) not in refused:
                    _keep_copy(storage, account, pk, copy)
            _let_go(storage, state, account, {(table, connector_ids.get(pk, pk) if table == settings.CONNECTORS
                                                else maps.get(items.KIND_OF_TABLE.get(table), {}).get(pk, pk)) for table, pk in taken})
            for clamp in _dicts(reply.get("clamped")):
                _apply_clamp(storage, account, clamp, maps, connector_ids, since)
            for kind, item_id in restore:
                items.restore_deleted(storage, state, account, kind, item_id)
            for job_id, expected in gaps:
                jobs.events_gap(storage, state, account, job_id, expected)
            usage.accept(state, account, batch.usage, reply)
            state.set(account, last_push_at=now)

    items.write_whole(storage, settle)


def _keep_copy(storage, account: str, conversation_id: str, copy: dict) -> None:
    row = storage.get_item(account, CONVERSATION, {"conversationId": conversation_id})
    if row is not None:
        storage.put_item(account, CONVERSATION, {**row, CLOUD_COPY: copy})


def _helpers_of(storage, account: str, taken: list[tuple[str, str]]) -> list[tuple[str, str]]:
    """The helpers the taken agents list: each went up inside its agent's spec."""
    from items import helpers

    found = []
    for table, graph_id in taken:
        if table == items.TABLE[items.AGENT]:
            nodes = (storage.get_item(account, table, {"graphId": graph_id}) or {}).get("nodes")
            found += [(sync_state.HELPERS_TABLE, helper_id) for node in _dicts(nodes) for helper_id in helpers.helper_ids_of(node.get("config"))]
    return found


def _apply_clamp(storage, account: str, clamp: dict, maps: dict, connector_ids: dict, since: set) -> None:
    """A row the server took with a time of its own: the row takes it, but one written again `since`,
    which the server hasn't seen. A part's or instruction's
    (the server made a version in this push, a pinned block clamped) is set a millisecond before,
    so the next pull's copy wins."""
    table, taken, item_id = str(clamp.get("table")), _text(clamp.get("updatedAt")), clamp.get("id")
    if not taken or not isinstance(item_id, str):
        return
    kind = items.KIND_OF_BODY.get(table)
    if WIRE_TABLES.get(table) == CONVERSATION:
        row = storage.get_item(account, CONVERSATION, {"conversationId": item_id})
        if row is None:
            return
        if CLOUD_COPY in row:
            row = {**row, CLOUD_COPY: {**row[CLOUD_COPY], "pinUpdatedAt" if table == "pins" else "updatedAt": taken}}
        if (CONVERSATION, item_id) not in since and after(row.get("updatedAt"), taken):
            row = {**row, "updatedAt": taken}
        storage.put_item(account, CONVERSATION, row)
        return
    if (WIRE_TABLES.get(table) or items.TABLE.get(kind), item_id) in since:
        return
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
        settings.clamp(storage, account, storage_table, connector_ids.get(item_id, item_id), taken,
                       since | {(t, connector_ids[pk]) for t, pk in since if t == settings.CONNECTORS and pk in connector_ids})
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


def apply_page(storage, state: sync_state.SyncState, account: str, page: dict, began: int) -> dict:
    """One pull page into the partition: last writer wins by updatedAt for projects, but for a row
    written here after the run `began`, which stays; a conversation and its pin take what changed in
    the cloud and keep what only changed here; messages insert-once; a tombstone deletes the row here
    whatever its time. Nothing is left pending but what differs from the cloud. Each row is compared
    and written in one write, so nothing written here falls in between. Returns what was written, per table."""
    counts = {"projects": 0, "conversations": 0, "pins": 0, "messages": 0, "tombstones": 0}
    apply = appliers(storage, state, account, began)
    for table in counts:
        for row in _dicts(page.get(table)):
            if table != "tombstones" or str(row.get("table")) not in items.KIND_OF_BODY:
                counts[table] += state.gaps.apply(account, table, row, lambda: apply[table](row))
    return counts


def appliers(storage, state: sync_state.SyncState, account: str, began: int) -> dict:
    """What writes one pulled row, each in one write, by the page's name for its kind."""
    def one(fn):
        def apply(row: dict) -> int:
            with applying():
                return storage.db.write(lambda _conn: fn(row))

        return apply

    return {"projects": one(lambda row: _apply_project(storage, state, account, row, began)),
            "conversations": one(lambda row: _apply_conversation(storage, state, account, row, began)),
            "pins": one(lambda row: _apply_pin(storage, state, account, row, began)),
            "messages": one(lambda row: _apply_message(storage, account, row)),
            "tombstones": one(lambda row: _apply_tombstone(storage, state, account, row))}


def of_a_deleted_chat(storage, account: str, row: dict) -> bool:
    return _tombstoned(storage, account, CONVERSATION, str(row.get("conversationId")))


def _apply_project(storage, state, account: str, pulled: dict, began: int) -> int:
    project_id, updated_at = _text(pulled.get("id")), _text(pulled.get("updatedAt"))
    if not project_id or not updated_at or _tombstoned(storage, account, PROJECT, project_id):
        return 0
    local = storage.get_item(account, PROJECT, {"projectId": project_id})
    if kept_here(storage, state, account, PROJECT, project_id, local, updated_at, began):
        return 0
    fields = {"name": pulled.get("name") or "", "updatedAt": updated_at, "syncOrigin": "cloud"}
    if local is None:
        storage.put_item(account, PROJECT, _spaced({"projectId": project_id, "createdAt": pulled.get("createdAt") or updated_at, **fields}, pulled))
    elif after(updated_at, local.get("updatedAt")):
        storage.put_item(account, PROJECT, _spaced({**local, **fields}, pulled))
    else:
        return 0
    state.unmark(account, [(PROJECT, project_id)])
    return 1


def _changed_here_last(state, account: str, conversation_id: str, updated_at: str, began: int) -> bool:
    """Whether the conversation has a change here that the cloud lacks, and the cloud's of `updated_at` isn't later."""
    at = state.changed_at(account, CONVERSATION, conversation_id)
    return at is not None and (at > began or not after(updated_at, sync_state.iso(at / 1000)))


def _merged(here, there, known, here_last: bool):
    """What a field changed on one side becomes: that side's. Changed on both, or never seen from the cloud, the one changed last."""
    if there == known:
        return here
    return here if here_last and here != known else there


def _apply_conversation(storage, state, account: str, pulled: dict, began: int) -> int:
    conversation_id, updated_at = _text(pulled.get("id")), _text(pulled.get("updatedAt"))
    if not conversation_id or not updated_at or _tombstoned(storage, account, CONVERSATION, conversation_id):
        return 0
    key = {"conversationId": conversation_id}
    local = storage.get_item(account, CONVERSATION, key)
    copy = (local or {}).get(CLOUD_COPY)
    if copy is not None and not after(updated_at, copy.get("updatedAt")):
        return 0
    fields = {name: pulled.get(name) for name in _PULLED_CONVERSATION_FIELDS}
    # The lists go by when something last happened in it, as the website's do; `updatedAt` on the wire is the time of a change to the row.
    fields["updatedAt"] = _text(pulled.get("activityAt")) or updated_at
    fields["syncOrigin"] = "cloud"
    known = {**(copy or {}), **{name: fields[name] or None for name in (*_CHANGED_FIELDS, "lastReadAt")}, "updatedAt": updated_at}
    if local is None:
        known["pinnedAt"] = fields["pinnedAt"] or None
        _settle_conversation(storage, state, account, _spaced({**key, "createdAt": pulled.get("createdAt") or updated_at, **fields, CLOUD_COPY: known}, pulled))
        return 1
    mine = _changed_here_last(state, account, conversation_id, updated_at, began)
    if copy is None:
        mine = mine or not after(updated_at, local.get("updatedAt"))
    for name in _CHANGED_FIELDS:
        fields[name] = _merged(local.get(name) or None, fields[name] or None, (copy or {}).get(name, _UNSEEN), mine)
    for name in _TIME_FIELDS:
        fields[name] = later_of(local.get(name), fields[name])
    if mine or state.is_marked(account, CONVERSATION, conversation_id):
        fields["updatedAt"] = later_of(local.get("updatedAt"), fields["updatedAt"])
    _settle_conversation(storage, state, account, _spaced({**local, **fields, "pinnedAt": local.get("pinnedAt"), CLOUD_COPY: known}, pulled))
    return 1


def _settle_conversation(storage, state, account: str, row: dict) -> None:
    """The row as the pull leaves it; its mark goes when nothing of it is left to go up."""
    key = (CONVERSATION, row["conversationId"])
    storage.put_item(account, CONVERSATION, row)
    if not any(_due(row, state.changed_at(account, *key) != sync_state.NO_EDIT)):
        state.unmark(account, [key])


def _apply_pin(storage, state, account: str, pulled: dict, began: int) -> int:
    conversation_id, updated_at = _text(pulled.get("id")), _text(pulled.get("updatedAt"))
    local = storage.get_item(account, CONVERSATION, {"conversationId": conversation_id}) if conversation_id and updated_at else None
    if local is None and state.gaps.has(account, "conversations", pulled):
        raise gaps.Waits
    copy = (local or {}).get(CLOUD_COPY)
    if copy is None or (copy.get("pinUpdatedAt") and not after(updated_at, copy["pinUpdatedAt"])):
        return 0
    here, there = local.get("pinnedAt") or None, pulled.get("pinnedAt") or None
    pinned_at = _merged(here, there, copy.get("pinnedAt", _UNSEEN), _changed_here_last(state, account, conversation_id, updated_at, began))
    _settle_conversation(storage, state, account, {**local, "pinnedAt": pinned_at, CLOUD_COPY: {**copy, "pinnedAt": there, "pinUpdatedAt": updated_at}})
    return int(pinned_at != here)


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
