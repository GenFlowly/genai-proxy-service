"""Memories cross as operations (UA-632): the signed-in account's `MEMOP#` rows
made here go up as the push's `memoryOps`, after the settings, each once
(`syncPushed` on the row once the server took it; a repeated push is harmless,
the server applies an operation once by id). Each is later than the memory it
changes, whatever the clock says (memory.MemoryStore), so one made while a push is under
way goes with the next and wins there. Every pull asks for the kind
(`kinds=memoryOps`) and applies the server's operations to the memory store in
the order they happened (memory.MemoryStore.apply_remote_op): the first such
pull brings one CREATE per live memory, so a Mac pushes nothing before that
history is in (`memory_history_pulled` in sync_state). A refusal (an edit of a
memory the server deleted, a lost race) counts the operation as pushed; the
pull settles what stands. Any other one does too, and marks the memory refused:
it isn't in the cloud as it is here until a later operation on it is taken.
This Mac's own partition never syncs.
"""
import logging
from typing import Callable, Optional

from hosts.mac import memory
from hosts.mac.sync.state import applying

logger = logging.getLogger(__name__)

TABLE = memory.TABLE
WIRE = "memoryOps"
KIND = "memoryOps"
SETTLED_BY_PULL = "MEMORY_CHANGED"
_WIRE_FIELDS = ("op", "target", "version", "type", "createdAt", "text", "placements", "kind", "category", "previousText",
                "from", "to", "sourceType", "conversationId", "messageId", "noteKey", "reason", "runId")


def pending(storage, account: str) -> list[dict]:
    """The operations made here the server hasn't taken, oldest first (the key carries the time)."""
    return [row for row in storage.query(account, TABLE, prefix=memory.OP)
            if not row.get(memory.SYNC_PUSHED) and row.get(memory.SYNC_ORIGIN) != memory.CLOUD]


def wire_op(row: dict) -> dict:
    return {"id": row["memoryId"], **{k: row[k] for k in _WIRE_FIELDS if row.get(k) is not None}}


def add_ops(storage, state, account: str, fits: Callable[[object, int], bool], body: dict, pushed: list, max_rows: int) -> None:
    """The pending operations into `body`, once the account's memory history has been pulled."""
    if not state.get(account)["memory_history_pulled"]:
        return
    rows = 0
    for row in pending(storage, account):
        if rows >= max_rows:
            break
        wire = wire_op(row)
        if not fits(wire, rows):
            break
        body.setdefault(WIRE, []).append(wire)
        pushed.append((TABLE, row["memoryId"]))
        rows += 1


def settle(storage, state, account: str, answers: list[tuple[str, Optional[str]]]) -> None:
    """The operations the server saw, in the order they went, each with its refusal (None: taken).
    All are pushed; the last one on a memory says whether the cloud has it as it is here."""
    for op_id, code in answers:
        row = storage.get_item(account, TABLE, {"memoryId": op_id})
        if row is None:
            continue
        if not row.get(memory.SYNC_PUSHED):
            storage.put_item(account, TABLE, {**row, memory.SYNC_PUSHED: True})
        key = (TABLE, str(row.get("target")))
        if code is None:
            state.unmark(account, [key])
        elif code != SETTLED_BY_PULL:
            state.refuse(account, [key], code)


def apply_page(storage, state, account: str, page: dict) -> int:
    """The page's operations into the memory store, oldest first; returns how many changed a memory."""
    ops = [o for o in page.get(WIRE) or [] if isinstance(o, dict)]
    if not ops:
        return 0
    ops.sort(key=lambda o: (str(o.get("createdAt") or ""), str(o.get("id") or "")))
    apply = applier(storage, account)
    changed = sum(state.gaps.apply(account, WIRE, op, lambda: apply(op)) for op in ops)
    if changed:
        logger.info("sync memory operations pulled applied=%s of=%s", changed, len(ops))
    return changed


def applier(storage, account: str) -> Callable[[dict], int]:
    """What writes one pulled operation, in one write."""
    store = memory.MemoryStore(storage)

    def apply(op: dict) -> int:
        with applying():
            changed = storage.db.write(lambda _conn: store.apply_remote_op(account, op))
        if changed:
            memory._forget_cached(account)
        return int(changed)

    return apply
