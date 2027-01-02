"""Memory on the Mac (I-9 rule 32, UA-619): the account's memories in the one
store, what changed them, what used them, and learning from Chat and Build
turns with the user's own key through the gateway.

Every row is a CustomerMemory item of the storage port, keyed by prefix:

* `MEM#<uuid>`: the memory, as the engine's MEMORY node reads it (text, kind,
  placements as {"PROFILE" | <projectId>: kind}, updatedAt, hitCount).
* `MEMOP#<13-digit ms>#<uuid>`: one operation of the change log, oldest first
  by key: CREATE, SET_TEXT, SET_PLACEMENTS or DELETE, with the memory's
  version after it, its text, where it applies, and the cause (who, the
  conversation, message and run it came from). The sync carries memories as
  these operations (hosts/mac/sync/memory_ops.py): one made here goes up once
  (`syncPushed`), one the cloud's feed brought is applied by `apply_remote_op`
  and kept with `syncOrigin: "cloud"`. A delete keeps only its DELETE (no text
  survives it).
* `MEMUSE#<uuid>#<turn>#<reply>`: one reply a memory went into (the MEMORY
  node and search_memories write them; hosts.mac.storage).
* `MEMRUN#<runId>`: one extraction run, for "How it was inferred".
* `MEMMARK#<conversationId>`: how many messages of a conversation were learned from.

The routes (routes/memory.py) answer the proxy's /memories* shapes, so the
Memory page works as This Mac with no change.
"""
import asyncio
import functools
import json
import logging
import os
import re
import threading
import time
import uuid
from dataclasses import dataclass
from typing import Callable, Optional

from hosts.mac.threads import in_thread
from ports import clock

logger = logging.getLogger(__name__)

TABLE = "CustomerMemory"
MEM = "MEM#"
OP = "MEMOP#"
USE = "MEMUSE#"
RUN = "MEMRUN#"
MARK = "MEMMARK#"
PROFILE = "PROFILE"
KINDS = ("CORE", "EPISODIC")
OPS = ("CREATE", "SET_TEXT", "SET_PLACEMENTS", "DELETE")
SYNC_ORIGIN = "syncOrigin"
SYNC_PUSHED = "syncPushed"
CLOUD = "cloud"
MAX_TEXT_CHARS = 500
MAX_MEMORY_CHARS = 300
MAX_QUOTE_CHARS = 280
MAX_USAGE_PAGE = 50
MAX_TRANSCRIPT_MESSAGES = 12
MAX_MESSAGE_CHARS = 2000
MAX_EXISTING_MEMORY_CHARS = 60_000
MAX_RUN_OPERATIONS = 50
MAX_REASON_CHARS = 300
FIRST_EXTRACTION_MIN_MESSAGES = 2
MESSAGES_PER_EXTRACTION = 4
EXTRACTION_MAX_TOKENS = 2048
_PROMPTS = os.path.join(os.path.dirname(os.path.abspath(__file__)), "prompts")
_WORD = re.compile(r"[a-z0-9]+")
_STOP_WORDS = frozenset(
    "the and for are but not you your with this that have has had was were will would can could should "
    "about from into than then they them their there what when where which who why how all any our out "
    "his her she him its it's i'm just also very more most some such".split())


def flush_delay_sec() -> float:
    """How long a turn below the batching threshold waits before it is learned from anyway."""
    try:
        return float(os.environ.get("MEMORY_FLUSH_DELAY_SEC", "30"))
    except ValueError:
        return 30.0


class MemoryRefused(Exception):
    """A refusal with the proxy's code (MemoryMessage), for the routes."""

    def __init__(self, status: int, code: str, **params):
        super().__init__(code)
        self.status, self.code, self.params = status, code, {k: str(v) for k, v in params.items()}


def now_iso() -> str:
    return clock.now_iso("milliseconds")


# --- placements ------------------------------------------------------------------

def placement_list(stored) -> list[dict]:
    """The stored map as the API's list: Profile first, then projects by id."""
    if not isinstance(stored, dict):
        return []
    out = [{"projectId": None, "kind": stored[PROFILE]}] if PROFILE in stored else []
    out += [{"projectId": key, "kind": value} for key, value in sorted(stored.items()) if key != PROFILE]
    return out


def placement_map(placements: list[dict]) -> dict:
    return {(p.get("projectId") or PROFILE): p["kind"] for p in placements}


def _kind(value, default: str = "EPISODIC") -> str:
    value = str(value or "").upper()
    return value if value in KINDS else default


def _clean_placements(value) -> list[dict]:
    """Placements as the wire carries them, each a project (or Profile) and a kind; anything else dropped."""
    if not isinstance(value, list):
        return []
    return [{"projectId": p.get("projectId") or None, "kind": _kind(p.get("kind"))} for p in value
            if isinstance(p, dict) and (p.get("projectId") is None or isinstance(p.get("projectId"), str))]


def view(row: dict) -> dict:
    """A stored memory as the API's CustomerMemory."""
    placements = placement_list(row.get("placements")) or [{"projectId": None, "kind": _kind(row.get("kind"))}]
    profile = next((p for p in placements if p["projectId"] is None), placements[0])
    return {
        "memoryId": row["memoryId"], "text": row.get("text") or "", "kind": profile["kind"],
        "category": row.get("category"), "sourceType": row.get("sourceType") or "USER",
        "sourceId": row.get("sourceId"), "createdAt": row.get("createdAt"), "updatedAt": row.get("updatedAt"),
        "placements": placements, "version": int(row.get("version") or 1), "tracked": True,
        "hitCount": int(row.get("hitCount") or 0), "lastUsedAt": row.get("lastUsedAt"),
    }


@dataclass
class Cause:
    type: str
    source_type: Optional[str] = None
    conversation_id: Optional[str] = None
    message_id: Optional[str] = None
    note_key: Optional[str] = None
    reason: Optional[str] = None
    run_id: Optional[str] = None


# --- the rows ----------------------------------------------------------------------

_last_op_ms = 0
_op_lock = threading.Lock()


def _stamp_after(memory: dict) -> str:
    """Now, but later than the memory's last change: a clock that stands still or goes back would make this one lose to it."""
    from hosts.mac.sync.rows import after, just_after

    stamp, last = now_iso(), str(memory.get("updatedAt") or "")
    return just_after(last) if last and not after(stamp, last) else stamp


def _op_clock() -> int:
    """Milliseconds, strictly rising in this process, so the log's keys sort in the order of its operations."""
    global _last_op_ms
    with _op_lock:
        _last_op_ms = max(int((time.time() + clock.ahead_s()) * 1000), _last_op_ms + 1)
        return _last_op_ms


class MemoryStore:
    """The memories, their change log, usage and runs, over the storage port. A change and its operation
    are one write."""

    def __init__(self, storage):
        self.storage = storage

    def memories(self, account_id: str) -> list[dict]:
        return [r for r in self.storage.query(account_id, TABLE, prefix=MEM) if r.get("text") is not None]

    def get(self, account_id: str, memory_id: str) -> Optional[dict]:
        if not memory_id.startswith(MEM):
            return None
        return self.storage.get_item(account_id, TABLE, {"memoryId": memory_id})

    def require(self, account_id: str, memory_id: str) -> dict:
        row = self.get(account_id, memory_id)
        if row is None:
            raise MemoryRefused(404, "MEMORY_NOT_FOUND")
        return row

    def _op(self, account_id: str, memory: dict, op: str, cause: Cause, *, previous_text=None,
            from_=None, to=None, stamp: str) -> None:
        op_id = f"{OP}{_op_clock():013d}#{uuid.uuid4()}"
        body = {
            "memoryId": op_id, "op": op, "target": memory["memoryId"], "version": memory.get("version"),
            "type": cause.type, "createdAt": stamp,
            **({"text": memory.get("text"), "placements": placement_list(memory.get("placements")),
                "kind": memory.get("kind"), "category": memory.get("category")} if op != "DELETE" else {}),
            **({"previousText": previous_text} if previous_text is not None else {}),
            **({"from": from_} if from_ is not None else {}), **({"to": to} if to is not None else {}),
            **{k: v for k, v in (("sourceType", cause.source_type), ("conversationId", cause.conversation_id),
                                 ("messageId", cause.message_id), ("noteKey", cause.note_key),
                                 ("reason", cause.reason), ("runId", cause.run_id)) if v},
        }
        self.storage.put_item(account_id, TABLE, body)

    def operations(self, account_id: str, memory_id: Optional[str] = None) -> list[dict]:
        ops = self.storage.query(account_id, TABLE, prefix=OP)
        return [o for o in ops if memory_id is None or o.get("target") == memory_id]

    def create(self, account_id: str, text: str, placements: list[dict], category: Optional[str],
               source_type: str, source_id: Optional[str], cause: Cause) -> dict:
        stamp = now_iso()
        stored = placement_map(placements)
        row = {
            "memoryId": f"{MEM}{uuid.uuid4()}", "text": text, "kind": stored.get(PROFILE) or placements[0]["kind"],
            "placements": stored, "category": category, "sourceType": source_type, "sourceId": source_id,
            "createdAt": stamp, "updatedAt": stamp, "version": 1, "hitCount": 0,
        }
        def write(_conn):
            self.storage.put_item(account_id, TABLE, row)
            self._op(account_id, row, "CREATE", cause, stamp=stamp)
            return row

        return self.storage.db.write(write)

    def set_text(self, account_id: str, memory: dict, text: str, cause: Cause) -> dict:
        stamp = _stamp_after(memory)
        changes = {"text": text, "updatedAt": stamp, "version": int(memory.get("version") or 1) + 1}

        def write(_conn):
            updated = self.storage.update_item(account_id, TABLE, {"memoryId": memory["memoryId"]}, changes)
            if updated is None:
                raise MemoryRefused(404, "MEMORY_NOT_FOUND")
            self._op(account_id, updated, "SET_TEXT", cause, previous_text=memory.get("text"), stamp=stamp)
            return updated

        return self.storage.db.write(write)

    def set_placements(self, account_id: str, memory: dict, placements: list[dict], cause: Cause,
                       from_: list[dict], to: list[dict]) -> dict:
        stored, stamp = placement_map(placements), _stamp_after(memory)
        changes = {"placements": stored, "kind": stored.get(PROFILE) or placements[0]["kind"],
                   "updatedAt": stamp, "version": int(memory.get("version") or 1) + 1}

        def write(_conn):
            updated = self.storage.update_item(account_id, TABLE, {"memoryId": memory["memoryId"]}, changes)
            if updated is None:
                raise MemoryRefused(404, "MEMORY_NOT_FOUND")
            self._op(account_id, updated, "SET_PLACEMENTS", cause, from_=from_, to=to, stamp=stamp)
            return updated

        return self.storage.db.write(write)

    def delete(self, account_id: str, memory: dict, cause: Cause) -> None:
        """The memory and its usage go, and its history with them; one DELETE operation stays for sync."""
        def write(_conn):
            last = self.get(account_id, memory["memoryId"]) or memory
            self._remove(account_id, memory["memoryId"])
            self._op(account_id, {"memoryId": memory["memoryId"], "version": int(last.get("version") or 1) + 1}, "DELETE", cause,
                     stamp=_stamp_after(last))

        self.storage.db.write(write)

    def _remove(self, account_id: str, memory_id: str) -> None:
        """The memory, its history and its usage go; what stands for it afterwards is the caller's one DELETE."""
        tail = memory_id[len(MEM):]
        for op in self.operations(account_id, memory_id):
            self.storage.delete_item(account_id, TABLE, {"memoryId": op["memoryId"]})
        for use in self.storage.query(account_id, TABLE, prefix=f"{USE}{tail}#"):
            self.storage.delete_item(account_id, TABLE, {"memoryId": use["memoryId"]})
        self.storage.delete_item(account_id, TABLE, {"memoryId": memory_id})

    def apply_remote_op(self, account_id: str, op: dict) -> bool:
        """One operation the cloud's feed carries (the push's shape, `id` for the row key), applied
        as the server applies a Mac's: once by id, a later change winning by `createdAt`. A beaten
        SET_TEXT or SET_PLACEMENTS changes nothing but still enters the log, so the history shows
        both texts; a memory the feed changes that isn't here (or whose DELETE here is older) is
        rebuilt from the operation's state. The operation is kept as a `MEMOP#` row marked
        `syncOrigin: cloud`, never pushed. Returns whether a memory changed."""
        from hosts.mac.sync.rows import after

        op_id, target, kind, created_at = op.get("id"), op.get("target"), op.get("op"), op.get("createdAt")
        if not (isinstance(op_id, str) and op_id.startswith(OP) and isinstance(target, str) and target.startswith(MEM)):
            return False
        if kind not in OPS or not isinstance(created_at, str) or not created_at:
            return False
        if self.storage.get_item(account_id, TABLE, {"memoryId": op_id}) is not None:
            return False
        row = {**{k: v for k, v in op.items() if k != "id"}, "memoryId": op_id, SYNC_ORIGIN: CLOUD}
        memory = self.get(account_id, target)
        version = op.get("version") if isinstance(op.get("version"), int) and op["version"] > 0 else int((memory or {}).get("version") or 1) + 1
        text = op.get("text") if isinstance(op.get("text"), str) and op.get("text") else None
        placements = _clean_placements(op.get("placements"))
        if memory is None:
            if kind == "DELETE" or text is None or not placements:
                return False
            deleted = next((o for o in reversed(self.operations(account_id, target)) if o.get("op") == "DELETE"), None)
            if deleted is not None and not after(created_at, deleted.get("createdAt")):
                return False
            stored = placement_map(placements)
            self.storage.put_item(account_id, TABLE, {
                "memoryId": target, "text": text, "kind": stored.get(PROFILE) or placements[0]["kind"], "placements": stored,
                "category": op.get("category") if isinstance(op.get("category"), str) else None,
                "sourceType": op.get("sourceType") if isinstance(op.get("sourceType"), str) else "USER",
                "sourceId": op.get("conversationId") or op.get("noteKey"), "createdAt": created_at, "updatedAt": created_at,
                "version": version, "hitCount": 0, SYNC_ORIGIN: CLOUD})
            self.storage.put_item(account_id, TABLE, row)
            return True
        if kind == "CREATE":
            return False
        later = after(created_at, memory.get("updatedAt"))
        if kind == "DELETE":
            if not later:
                return False
            self._remove(account_id, target)
            self.storage.put_item(account_id, TABLE, row)
            return True
        if (text is None) if kind == "SET_TEXT" else (not placements):
            return False
        if kind == "SET_TEXT":
            row.setdefault("previousText", memory.get("text"))
        # The operation carries the whole memory as the cloud keeps it: a change made here that the cloud took as beaten goes too.
        changes = {"text": text} if text is not None else {}
        if placements:
            stored = placement_map(placements)
            changes.update(placements=stored, kind=stored.get(PROFILE) or placements[0]["kind"])
        if later:
            self.storage.update_item(account_id, TABLE, {"memoryId": target}, {**changes, "updatedAt": created_at, "version": version})
        self.storage.put_item(account_id, TABLE, row)
        return later

    def usage(self, account_id: str, memory_id: str) -> list[dict]:
        rows = self.storage.query(account_id, TABLE, prefix=f"{USE}{memory_id[len(MEM):]}#")
        return sorted(rows, key=lambda r: (str(r.get("usedAt") or ""), r["memoryId"]), reverse=True)

    def put_run(self, account_id: str, run: dict) -> None:
        self.storage.put_item(account_id, TABLE, {"memoryId": f"{RUN}{run['runId']}", **run})

    def run(self, account_id: str, run_id: str) -> Optional[dict]:
        return self.storage.get_item(account_id, TABLE, {"memoryId": f"{RUN}{run_id}"})

    def mark(self, account_id: str, conversation_id: str) -> Optional[int]:
        row = self.storage.get_item(account_id, TABLE, {"memoryId": f"{MARK}{conversation_id}"})
        return int(row["processed"]) if row and row.get("processed") is not None else None

    def set_mark(self, account_id: str, conversation_id: str, processed: int) -> None:
        self.storage.put_item(account_id, TABLE, {"memoryId": f"{MARK}{conversation_id}", "processed": processed,
                                                  "updatedAt": now_iso()})


# --- the service the routes call -------------------------------------------------

def _forget_cached(account_id: str) -> None:
    """The MEMORY node keeps an account's memories a minute; a change shows at once."""
    try:
        from graph.nodes import memory as node

        node.forget_cached_memories(account_id)
    except Exception:
        pass


def valid_text(text) -> str:
    trimmed = (text or "").strip() if isinstance(text, str) else ""
    if not trimmed:
        raise MemoryRefused(400, "MEMORY_TEXT_BLANK")
    if len(trimmed) > MAX_TEXT_CHARS:
        raise MemoryRefused(400, "MEMORY_TEXT_TOO_LONG", max=MAX_TEXT_CHARS)
    return trimmed


def _in_one_write(change):
    """A change of a memory looks at it and writes it in one write, so none is made on what it no longer is."""
    @functools.wraps(change)
    def one_write(self, account_id, *args, **kwargs):
        out = self.storage.db.write(lambda _conn: change(self, account_id, *args, **kwargs))
        _forget_cached(account_id)
        return out

    return one_write


class MemoryService:
    def __init__(self, storage):
        self.storage = storage
        self.rows = MemoryStore(storage)

    def _project_exists(self, account_id: str, project_id: str) -> None:
        if not _project_lookup(account_id, project_id):
            raise MemoryRefused(400, "MEMORY_PROJECT_NOT_FOUND", projectId=project_id)

    def list(self, account_id: str) -> list[dict]:
        out = [view(r) for r in self.rows.memories(account_id)]
        return sorted(out, key=lambda m: str(m["updatedAt"] or ""), reverse=True)

    def create(self, account_id: str, body: dict) -> dict:
        text = valid_text(body.get("text"))
        project_id = body.get("projectId") or None
        if project_id:
            self._project_exists(account_id, project_id)
        row = self.rows.create(account_id, text, [{"projectId": project_id, "kind": _kind(body.get("kind"))}],
                               None, "USER", None, Cause("ADDED_BY_YOU"))
        _forget_cached(account_id)
        return view(row)

    @_in_one_write
    def edit(self, account_id: str, memory_id: str, body: dict) -> dict:
        memory = self.rows.require(account_id, memory_id)
        text = valid_text(body.get("text"))
        version = int(memory.get("version") or 1)
        if body.get("baseVersion") != version:
            raise MemoryRefused(409, "MEMORY_VERSION_CONFLICT", version=version)
        if text == memory.get("text"):
            return view(memory)
        return view(self.rows.set_text(account_id, memory, text, Cause("EDITED_BY_YOU")))

    @_in_one_write
    def move(self, account_id: str, memory_id: str, body: dict) -> dict:
        memory = self.rows.require(account_id, memory_id)
        current = placement_list(memory.get("placements"))
        source = next((p for p in current if p["projectId"] == (body.get("fromProjectId") or None)), None)
        if source is None:
            raise MemoryRefused(400, "MEMORY_NOT_APPLIED_THERE")
        to_project = body.get("toProjectId") or None
        if to_project:
            self._project_exists(account_id, to_project)
        target = {"projectId": to_project, "kind": _kind(body.get("kind"))}
        if to_project is None or source["projectId"] is None:
            following = [target]
        else:
            following = [p for p in current if p["projectId"] not in (source["projectId"], to_project)] + [target]
        if placement_map(following) == placement_map(current):
            raise MemoryRefused(400, "MEMORY_ALREADY_APPLIED_THERE")
        moved = current if to_project is None else [source]
        return view(self.rows.set_placements(account_id, memory, following, Cause("MOVED"), moved, [target]))

    @_in_one_write
    def copy(self, account_id: str, memory_id: str, body: dict) -> dict:
        memory = self.rows.require(account_id, memory_id)
        current = placement_list(memory.get("placements"))
        if any(p["projectId"] is None for p in current):
            raise MemoryRefused(400, "MEMORY_PROFILE_ALREADY_EVERYWHERE")
        source = next((p for p in current if p["projectId"] == body.get("fromProjectId")), None)
        if source is None:
            raise MemoryRefused(400, "MEMORY_NOT_APPLIED_THERE")
        to_project = body.get("toProjectId")
        if any(p["projectId"] == to_project for p in current):
            raise MemoryRefused(400, "MEMORY_ALREADY_IN_PROJECT")
        if not to_project:
            raise MemoryRefused(400, "MEMORY_NOT_APPLIED_THERE")
        self._project_exists(account_id, to_project)
        target = {"projectId": to_project, "kind": _kind(body.get("kind"))}
        return view(self.rows.set_placements(account_id, memory, current + [target], Cause("COPIED"), [source], [target]))

    @_in_one_write
    def delete(self, account_id: str, memory_id: str, project_id: Optional[str] = None,
               cause: Optional[Cause] = None) -> bool:
        memory = self.rows.require(account_id, memory_id)
        if project_id:
            current = placement_list(memory.get("placements"))
            placement = next((p for p in current if p["projectId"] == project_id), None)
            if placement is None:
                raise MemoryRefused(400, "MEMORY_NOT_IN_PROJECT")
            if len(current) > 1:
                self.rows.set_placements(account_id, memory, [p for p in current if p is not placement],
                                         cause or Cause("REMOVED_FROM_PROJECT"), [placement], [])
                return False
        self.rows.delete(account_id, memory, cause or Cause("REMOVED_BY_YOU"))
        return True

    def delete_all(self, account_id: str) -> int:
        memories = self.rows.memories(account_id)
        for memory in memories:
            self.rows.delete(account_id, memory, Cause("REMOVED_BY_YOU"))
        for run in self.storage.query(account_id, TABLE, prefix=RUN):
            self.storage.delete_item(account_id, TABLE, {"memoryId": run["memoryId"]})
        _forget_cached(account_id)
        return len(memories)

    # --- reads that join the conversations ---------------------------------------
    def _conversation(self, account_id: str, conversation_id: Optional[str]) -> tuple[Optional[str], bool]:
        if not conversation_id:
            return None, False
        row = self.storage.get_item(account_id, "Conversation", {"conversationId": conversation_id})
        if row is None or row.get("is_delete") or row.get("deletedAt"):
            return None, False
        return row.get("title"), True

    def _message(self, account_id: str, message_id: Optional[str]) -> Optional[dict]:
        return self.storage.get_item(account_id, "Message", {"messageId": message_id}) if message_id else None

    def _change(self, account_id: str, op: dict, titles: dict) -> dict:
        conversation_id = op.get("conversationId")
        if conversation_id not in titles:
            titles[conversation_id] = self._conversation(account_id, conversation_id)
        title, available = titles[conversation_id]
        said = None
        if available and op.get("messageId"):
            message = self._message(account_id, op["messageId"])
            if message and message.get("role") == "user":
                said = _quote(message.get("text") or "")
        return {
            "changeId": op["memoryId"], "type": op.get("type"), "createdAt": op.get("createdAt"),
            "version": op.get("version"), "text": op.get("text"), "previousText": op.get("previousText"),
            "sourceType": op.get("sourceType"), "conversationId": conversation_id, "messageId": op.get("messageId"),
            "noteKey": op.get("noteKey"), "reason": op.get("reason"), "runId": op.get("runId"),
            "from": op.get("from"), "to": op.get("to"),
            "conversationTitle": title if conversation_id else None,
            "conversationAvailable": available if conversation_id else None, "youSaid": said,
        }

    def detail(self, account_id: str, memory_id: str) -> dict:
        memory = self.rows.require(account_id, memory_id)
        titles: dict = {}
        changes = [self._change(account_id, op, titles) for op in self.rows.operations(account_id, memory_id)
                   if op.get("op") != "DELETE"]
        changes.reverse()
        return {"memory": view(memory), "versions": sorted(changes, key=lambda c: c["version"] or 0, reverse=True),
                "changes": changes}

    def usage_page(self, account_id: str, memory_id: str, limit: int, cursor: Optional[str]) -> dict:
        memory = self.rows.require(account_id, memory_id)
        rows = self.rows.usage(account_id, memory_id)
        start = 0
        if cursor:
            keys = [r["memoryId"] for r in rows]
            start = keys.index(cursor) + 1 if cursor in keys else len(rows)
        limit = max(1, min(MAX_USAGE_PAGE, limit))
        page = rows[start:start + limit]
        titles: dict = {}
        items = []
        for row in page:
            conversation_id = row.get("conversationId")
            if conversation_id not in titles:
                titles[conversation_id] = self._conversation(account_id, conversation_id)
            title, available = titles[conversation_id]
            items.append({"conversationId": conversation_id, "messageId": row.get("messageId"),
                          "usedAt": row.get("usedAt"), "how": row.get("how"), "conversationTitle": title,
                          "conversationAvailable": available})
        more = start + limit < len(rows)
        return {"items": items, "nextCursor": page[-1]["memoryId"] if more and page else None,
                "total": int(memory.get("hitCount") or 0)}

    def inference(self, account_id: str, memory_id: str, run_id: str) -> dict:
        memory = self.rows.require(account_id, memory_id)
        run = self.rows.run(account_id, run_id)
        if run is None:
            raise MemoryRefused(404, "MEMORY_NOT_FOUND")
        titles: dict = {}
        ops = self.rows.operations(account_id, memory_id)
        change_op = next((o for o in reversed(ops) if o.get("runId") == run_id), None)
        if change_op is None and not any(o.get("memoryId") == memory_id for o in run.get("operations") or []):
            raise MemoryRefused(404, "MEMORY_NOT_FOUND")
        existing = {m["memoryId"] for m in self.rows.memories(account_id)}
        operations = [({**o, "text": None, "reason": None, "memoryDeleted": True}
                       if o.get("op") != "DELETE" and o.get("memoryId") and o["memoryId"] not in existing else o)
                      for o in run.get("operations") or []]
        conversation_id = run.get("conversationId")
        title, available = self._conversation(account_id, conversation_id)
        change = self._change(account_id, change_op, titles) if change_op else None
        excerpts = []
        if available:
            for index, message_id in enumerate(run.get("messageIds") or [], start=1):
                message = self._message(account_id, message_id)
                if not message:
                    continue
                vendor = None
                if message.get("role") == "assistant":
                    vendor = ((message.get("aiConfig") or [{}])[0] or {}).get("aiVendor")
                excerpts.append({"messageId": message_id, "role": message.get("role"), "vendor": vendor,
                                 "index": index, "text": _quote(message.get("text") or ""),
                                 "taken": bool(change and change.get("messageId") == message_id)})
        clean = {k: v for k, v in run.items() if k not in ("memoryId", "customerId")}
        return {"memory": view(memory), "change": change, "run": {**clean, "operations": operations},
                "excerpts": excerpts, "conversationTitle": title,
                "conversationDeleted": bool(conversation_id) and not available}

    def learned_facts(self, account_id: str, conversation_id: str, message_id: str) -> dict:
        message = self._message(account_id, message_id)
        if message is None or message.get("conversationId") != conversation_id:
            raise MemoryRefused(404, "MEMORY_MESSAGE_NOT_FOUND")
        raw = message.get("learnedFactsJson")
        if raw is None:
            return {"status": "pending"}
        try:
            facts = json.loads(raw)
        except ValueError:
            facts = []
        existing = {m["memoryId"] for m in self.rows.memories(account_id)}
        return {"status": "done", "facts": [f for f in facts if f.get("memoryId") in existing]}


def _quote(text: str) -> str:
    flat = " ".join(text.split())
    return flat if len(flat) <= MAX_QUOTE_CHARS else flat[:MAX_QUOTE_CHARS].rstrip() + "…"


# --- hooks other modules provide ------------------------------------------------------

Settings = Callable[[str], dict]
_settings: Optional[Settings] = None
_consent: Optional[Callable[[str], bool]] = None
_projects: Optional[Callable[[str, str], bool]] = None
_model_picker: Optional[Callable[[str, dict], Optional[tuple[str, str]]]] = None


def register_settings(settings: Settings) -> None:
    """settings(account_id) -> {"learnFromChats", "learnFromNotes", "useInReplies"}: the profile's
    memory switches (the item layer's). Unset, every switch is on."""
    global _settings
    _settings = settings


def register_consent(consent: Callable[[str], bool]) -> None:
    """consent(account_id) -> whether the person agreed to AI use of their data (UA-616)."""
    global _consent
    _consent = consent


def register_projects(exists: Callable[[str, str], bool]) -> None:
    """exists(account_id, project_id): the item layer's project lookup."""
    global _projects
    _projects = exists


def register_model_picker(picker: Callable[[str, dict], Optional[tuple[str, str]]]) -> None:
    """picker(account_id, ai_config) -> (provider, model) to learn with, or None: the keys layer's."""
    global _model_picker
    _model_picker = picker


def settings_of(account_id: str) -> dict:
    found = {"learnFromChats": True, "learnFromNotes": True, "useInReplies": True}
    if _settings is not None:
        try:
            found.update({k: bool(v) for k, v in (_settings(account_id) or {}).items() if k in found})
        except Exception:
            logger.warning("Memory settings could not be read; memory is off for this call", exc_info=True)
            return {k: False for k in found}
    return found


def consented(account_id: str) -> bool:
    if _consent is None:
        return True
    try:
        return bool(_consent(account_id))
    except Exception:
        logger.warning("AI-data consent could not be read; memory is off for this call", exc_info=True)
        return False


def _project_lookup(account_id: str, project_id: str) -> bool:
    if _projects is not None:
        return bool(_projects(account_id, project_id))
    import ports

    store = ports.installed("storage")
    try:
        return store.get_item(account_id, "Project", {"projectId": project_id}) is not None
    except ValueError:
        return True


# --- the gate on turns ------------------------------------------------------------------

def turn_memory(account_id: str, body: dict) -> bool:
    """Whether memories go into this turn: the request's useLearnedPreferences (on unless
    false), the account's Use in replies, and the AI-data consent."""
    return body.get("useLearnedPreferences") is not False and settings_of(account_id)["useInReplies"] \
        and consented(account_id)


# --- learning from turns ---------------------------------------------------------------

def _prompt(name: str) -> str:
    with open(os.path.join(_PROMPTS, name), encoding="utf-8") as f:
        return f.read()


def fit_text(text: str, limit: int = MAX_MEMORY_CHARS) -> str:
    text = " ".join(text.split())
    if len(text) <= limit:
        return text
    cut = text[:limit]
    at = max(cut.rfind(". "), cut.rfind("; "))
    return (cut[:at + 1] if at > limit // 2 else cut.rsplit(" ", 1)[0]).rstrip(" ,;") or cut


def _words(text: str) -> set[str]:
    return {w for w in _WORD.findall(text.lower()) if len(w) >= 3 and w not in _STOP_WORDS}


def parse_operations(raw: str) -> list[dict]:
    cleaned = raw.strip()
    cleaned = re.sub(r"^```(?:json)?", "", cleaned).strip()
    cleaned = re.sub(r"```$", "", cleaned).strip()
    if not cleaned:
        raise ValueError("blank memory-extraction output")
    start, end = cleaned.find("{"), cleaned.rfind("}")
    data = json.loads(cleaned[start:end + 1] if start >= 0 and end > start else cleaned)
    ops = data.get("operations") if isinstance(data, dict) else None
    if not isinstance(ops, list):
        raise ValueError("no operations in memory-extraction output")
    return [o for o in ops if isinstance(o, dict) and isinstance(o.get("op"), str)]


_LLM_PROVIDERS = {"openai", "anthropic", "gemini", "xai", "mistral", "groq", "deepseek", "cohere", "perplexity",
                  "together_ai", "fireworks_ai", "nvidia_nim"}


def _recent_model(storage, account_id: str) -> Optional[tuple[str, str]]:
    """The model of the account's newest answered LLM reply: one with a key on this Mac."""
    from turn_semantics.turn import provider_of

    db = getattr(storage, "db", None)
    if db is None:
        return None
    rows = db.conn().execute(
        "SELECT body FROM items WHERE account_id = ? AND tbl = 'Message' AND json_extract(body, '$.role') = 'assistant'"
        " AND json_extract(body, '$.errorJson') IS NULL ORDER BY json_extract(body, '$.createdAt') DESC LIMIT 50",
        (account_id,)).fetchall()
    for (body,) in rows:
        config = (json.loads(body).get("aiConfig") or [{}])[0] or {}
        provider = provider_of(str(config.get("aiVendor") or ""))
        if provider in _LLM_PROVIDERS and config.get("model"):
            return provider, config["model"]
    return None


def pick_model(storage, account_id: str, ai_config: dict) -> Optional[tuple[str, str]]:
    if _model_picker is not None:
        return _model_picker(account_id, ai_config)
    from turn_semantics.turn import provider_of

    provider = provider_of(str(ai_config.get("aiVendor") or ""))
    if provider in _LLM_PROVIDERS and ai_config.get("model"):
        return provider, ai_config["model"]
    return _recent_model(storage, account_id)


async def _complete(account_id: str, provider: str, model: str, system: str, user: str) -> tuple[str, dict]:
    """One call to the account's model through the gateway; the text and its token counts."""
    from langchain_core.messages import HumanMessage, SystemMessage

    from graph.credentials import resolve_credentials
    from graph.llm_factory import get_llm
    from ports import partition

    with partition.use(account_id):
        llm = get_llm(provider, resolve_credentials(account_id, provider), model, max_tokens=EXTRACTION_MAX_TOKENS)
        answer = await llm.ainvoke([SystemMessage(content=system), HumanMessage(content=user)])
    content = answer.content
    if isinstance(content, list):
        content = "".join(p.get("text", "") if isinstance(p, dict) else str(p) for p in content)
    usage = getattr(answer, "usage_metadata", None) or {}
    return str(content), {"input": int(usage.get("input_tokens") or 0), "output": int(usage.get("output_tokens") or 0)}


class Learner:
    """Learns from a conversation after its turns (the proxy's MemoryExtractionService,
    simplified to one process): the first exchange, then every two more, and a
    turn below that is learned from after flush_delay_sec anyway."""

    def __init__(self, service: MemoryService, complete=_complete):
        self.service = service
        self.rows = service.rows
        self.storage = service.storage
        self.complete = complete
        self._locks: dict[tuple[str, str], asyncio.Lock] = {}
        self._flushes: dict[tuple[str, str], asyncio.Task] = {}
        self._tasks: dict[asyncio.Task, str] = {}

    def after_turn(self, account_id: str, conversation_id: str, reply_id: str, ai_config: dict,
                   project_id: Optional[str]) -> None:
        task = asyncio.get_running_loop().create_task(
            self.learn(account_id, conversation_id, reply_id, ai_config, project_id, deferred=False))
        self._tasks[task] = account_id
        task.add_done_callback(lambda t: self._tasks.pop(t, None))

    async def leave(self, account_id: str) -> None:
        """The account's rows are about to go from this Mac: what is learned from its chats now, or was about to
        be, ends first, with the write it is in."""
        ending = [t for t, account in self._tasks.items() if account == account_id]
        ending += [t for (account, _), t in self._flushes.items() if account == account_id and not t.done()]
        for task in ending:
            task.cancel()
        if ending:
            await asyncio.wait(ending)

    async def idle(self) -> None:
        while self._tasks or any(not t.done() for t in self._flushes.values()):
            await asyncio.gather(*list(self._tasks), *[t for t in self._flushes.values() if not t.done()],
                                 return_exceptions=True)

    def _thread(self, account_id: str, conversation_id: str, head: str) -> list[dict]:
        from items import messages

        return messages.thread(self.storage.conversation_messages(account_id, conversation_id), head)

    async def _settle(self, account_id: str, reply_id: str, facts: list[dict]) -> None:
        # Off the loop thread: a write that waits for the file would otherwise hold the loop the checkpointer needs to commit.
        try:
            await in_thread(self.storage.update_item, account_id, "Message", {"messageId": reply_id},
                                    {"learnedFactsJson": json.dumps(facts, separators=(",", ":"))})
        except Exception:
            logger.warning("The learned facts of reply %s could not be written", reply_id, exc_info=True)

    async def learn(self, account_id, conversation_id, reply_id, ai_config, project_id, *, deferred: bool) -> None:
        key = (account_id, conversation_id)
        lock = self._locks.setdefault(key, asyncio.Lock())
        async with lock:
            try:
                await self._learn(account_id, conversation_id, reply_id, ai_config, project_id, deferred)
            except Exception:
                logger.warning("Memory extraction for conversation %s failed", conversation_id, exc_info=True)
                await self._settle(account_id, reply_id, [])

    async def _learn(self, account_id, conversation_id, reply_id, ai_config, project_id, deferred) -> None:
        if not settings_of(account_id)["learnFromChats"] or not consented(account_id):
            await self._settle(account_id, reply_id, [])
            return
        thread = await in_thread(self._thread, account_id, conversation_id, reply_id)
        if not thread:
            await self._settle(account_id, reply_id, [])
            return
        processed = await in_thread(self.rows.mark, account_id, conversation_id)
        fresh = len(thread) - (processed or 0)
        if fresh < 1:
            await self._settle(account_id, reply_id, [])
            return
        threshold = FIRST_EXTRACTION_MIN_MESSAGES if processed is None else MESSAGES_PER_EXTRACTION
        if not deferred and fresh < threshold:
            self._defer(account_id, conversation_id, reply_id, ai_config, project_id)
            return
        model = await in_thread(pick_model, self.storage, account_id, ai_config)
        if model is None:
            logger.info("Memory extraction for %s skipped: no model with a key on this Mac", conversation_id)
            await self._settle(account_id, reply_id, [])
            return
        recent = thread[-MAX_TRANSCRIPT_MESSAGES:]
        lines = [f"[{i}] {'Assistant' if m.get('role') == 'assistant' else 'User'}: "
                 f"{(m.get('text') or '')[:MAX_MESSAGE_CHARS]}" for i, m in enumerate(recent, start=1)]
        message_ids = {i: m["messageId"] for i, m in enumerate(recent, start=1)}
        added, run_id = await self._extract(account_id, "\n".join(lines), conversation_id, project_id,
                                            message_ids, reply_id, model)
        await in_thread(self.rows.set_mark, account_id, conversation_id, len(thread))
        await self._settle(account_id, reply_id, [{"memoryId": m["memoryId"], "text": m["text"], "kind": m["kind"],
                                             "runId": run_id} for m in added])

    def _defer(self, account_id, conversation_id, reply_id, ai_config, project_id) -> None:
        key = (account_id, conversation_id)
        previous = self._flushes.get(key)
        if previous is not None and not previous.done():
            previous.cancel()

        async def flush():
            await asyncio.sleep(flush_delay_sec())
            await self.learn(account_id, conversation_id, reply_id, ai_config, project_id, deferred=True)

        self._flushes[key] = asyncio.get_running_loop().create_task(flush())

    def _existing(self, account_id: str, project_id: Optional[str], content: str) -> list[tuple[dict, dict]]:
        shown = []
        for memory in self.rows.memories(account_id):
            placements = placement_list(memory.get("placements"))
            here = next((p for p in placements if p["projectId"] is None), None) or \
                (next((p for p in placements if p["projectId"] == project_id), None) if project_id else None)
            if here is None:
                continue
            shown.append((memory, {"memoryId": memory["memoryId"], "kind": here["kind"],
                                   "appliesIn": "profile" if here["projectId"] is None else "this project",
                                   "category": memory.get("category"), "text": memory.get("text")}))
        words = _words(content)
        shown.sort(key=lambda e: (len(_words(f"{e[0].get('text')} {e[0].get('category') or ''}") & words),
                                  max(str(e[0].get("updatedAt") or ""), str(e[0].get("lastUsedAt") or ""))),
                   reverse=True)
        out, chars = [], 2
        for entry in shown:
            size = len(json.dumps(entry[1])) + 1
            if chars + size > MAX_EXISTING_MEMORY_CHARS:
                break
            out.append(entry)
            chars += size
        return out

    async def _extract(self, account_id, content, conversation_id, project_id, message_ids, reply_id, model):
        run_id = str(uuid.uuid4())
        started = time.monotonic()
        started_at = now_iso()
        existing = await in_thread(self._existing, account_id, project_id, content)
        user = (_prompt("memory-extraction.user.txt")
                .replace("{{existingMemories}}", json.dumps([v for _, v in existing], ensure_ascii=False))
                .replace("{{sourceType}}", "conversation").replace("{{content}}", content))
        raw, usage = await self.complete(account_id, model[0], model[1], _prompt("memory-extraction.system.txt"), user)
        operations = parse_operations(raw)
        seen = {m["memoryId"]: m for m, _ in existing}
        added: list[dict] = []
        recorded = []
        for op in operations:
            before = len(added)
            try:
                changed = await in_thread(self._apply, account_id, op, seen, conversation_id, project_id,
                                                  message_ids, run_id, added)
                outcome = "applied" if changed else "noop"
            except Exception:
                logger.warning("A memory operation could not be applied", exc_info=True)
                outcome = "error"
            reason = (op.get("reason") or "").strip()[:MAX_REASON_CHARS] or None
            recorded.append({"op": str(op.get("op")).upper(),
                             "memoryId": added[before]["memoryId"] if len(added) > before else op.get("memoryId"),
                             "text": fit_text(op["text"].strip()) if isinstance(op.get("text"), str) else None,
                             "reason": reason, "messageIndex": op.get("messageIndex"), "outcome": outcome})
        run = {
            "runId": run_id, "source": "conversation", "conversationId": conversation_id, "projectId": project_id,
            "turnMessageId": None, "messageIds": [message_ids[i] for i in sorted(message_ids)],
            "responsesRead": [], "existingShown": len(existing), "agentId": None,
            "vendor": model[0], "model": model[1], "startedAt": started_at,
            "durationMs": int((time.monotonic() - started) * 1000), "inputTokens": usage["input"],
            "outputTokens": usage["output"], "costUsd": None,
            "operations": recorded[:MAX_RUN_OPERATIONS], "truncated": len(recorded) > MAX_RUN_OPERATIONS,
        }
        await in_thread(self.rows.put_run, account_id, run)
        _forget_cached(account_id)
        return added, run_id

    def _cause(self, type_, op, conversation_id, message_ids, run_id) -> Cause:
        index = op.get("messageIndex")
        return Cause(type_, "CONVERSATION", conversation_id,
                     message_ids.get(index) if isinstance(index, int) else None, None,
                     (op.get("reason") or "").strip()[:MAX_REASON_CHARS] or None, run_id)

    def _apply(self, account_id, op, seen, conversation_id, project_id, message_ids, run_id, added) -> bool:
        name = str(op.get("op")).upper()
        text = fit_text(op["text"].strip()) if isinstance(op.get("text"), str) and op["text"].strip() else None
        if name == "ADD":
            if not text:
                return False
            memory = self.rows.create(account_id, text, [{"projectId": project_id, "kind": _kind(op.get("kind"))}],
                                      (op.get("category") or None) and str(op["category"])[:50], "CONVERSATION",
                                      conversation_id, self._cause("LEARNED", op, conversation_id, message_ids, run_id))
            added.append(memory)
            return True
        if name not in ("UPDATE", "DELETE") or op.get("memoryId") not in seen:
            return False

        def change(_conn) -> bool:
            target = self._as_seen(account_id, seen[op["memoryId"]])
            if target is None:
                return False
            if name == "UPDATE":
                if not text or text == target.get("text"):
                    return False
                cause = self._cause("UPDATED", op, conversation_id, message_ids, run_id)
                seen[op["memoryId"]] = self.rows.set_text(account_id, target, text, cause)
                return True
            in_project = project_id if project_id and any(
                p["projectId"] == project_id for p in placement_list(target.get("placements"))) else None
            self.service.delete(account_id, target["memoryId"], in_project,
                                cause=self._cause("REMOVED_FROM_PROJECT", op, conversation_id, message_ids, run_id))
            return True

        return self.storage.db.write(change)

    def _as_seen(self, account_id: str, seen: dict) -> Optional[dict]:
        """The memory now, if it is still the one the model was shown. The model answers seconds later: what a
        person, another chat or another device made of the memory by then stays."""
        now = self.rows.get(account_id, seen["memoryId"])
        same = now is not None and all(now.get(field) == seen.get(field) for field in ("version", "text", "placements"))
        return now if same else None


# --- the process's service ---------------------------------------------------------------

_service: Optional[MemoryService] = None
_learner: Optional[Learner] = None


def install(storage) -> MemoryService:
    global _service, _learner
    _service = MemoryService(storage)
    _learner = Learner(_service)
    return _service


def service() -> MemoryService:
    if _service is None:
        raise RuntimeError("memory is not installed")
    return _service


def learner() -> Learner:
    if _learner is None:
        raise RuntimeError("memory is not installed")
    return _learner


def reset() -> None:
    global _service, _learner
    _service = _learner = None
