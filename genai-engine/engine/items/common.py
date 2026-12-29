"""What every item module shares: the refusal, the clock, page sizes and
listing cursors, tombstones and the space rule."""
import datetime
import json
import re
from typing import Callable, Iterable, Optional

from ports import clock

TOMBSTONES = "ItemTombstones"
SPACE_CHAT = "chat"
SPACE_BUILD = "build"
STATUS_SUCCESS = {"status": "success"}


class Refused(Exception):
    """A refusal in the proxy's terms: an HTTP status, a message code, its params."""

    def __init__(self, status: int, code: str, **params):
        super().__init__(code)
        self.status = status
        self.code = code
        self.params = {k: str(v) for k, v in params.items()}

    def body(self) -> dict:
        return {"code": self.code, **({"params": self.params} if self.params else {})}


def now_iso() -> str:
    return clock.now_iso()


def just_after(stamp) -> str:
    """The time a millisecond after `stamp`, or now when that isn't one."""
    try:
        at = datetime.datetime.fromisoformat(re.sub(r"(\.\d{6})\d+", r"\1", stamp).replace("Z", "+00:00"))
    except (TypeError, ValueError):
        return now_iso()
    later = (at + datetime.timedelta(milliseconds=1)).astimezone(datetime.timezone.utc)
    return later.isoformat(timespec="milliseconds").replace("+00:00", "Z")


def later_than(*stamps) -> str:
    """Now, or a millisecond after the latest of `stamps` (None left out) when the clock is behind
    it: the sync goes by time, and drops a change that isn't later than what it changes."""
    return max([now_iso(), *(just_after(stamp) for stamp in stamps if stamp)])


def missing(name: str) -> Refused:
    return Refused(400, "MISSING_PARAMETER", name=name)


def text_or_none(value) -> Optional[str]:
    return value if isinstance(value, str) and value.strip() else None


def page_size(raw, default: int, maximum: int = 50) -> int:
    """The proxy's `pageSize`: an integer coerced into 1..maximum, `default` when absent or unreadable."""
    try:
        value = int(raw) if raw is not None and str(raw).strip() else default
    except (TypeError, ValueError):
        value = default
    return max(1, min(maximum, value))


def space_of(row: Optional[dict]) -> str:
    """A stored row's space: only `build` is written; absent is chat (Space.ofStored)."""
    return SPACE_BUILD if (row or {}).get("space") == SPACE_BUILD else SPACE_CHAT


def parse_space(value) -> str:
    """The space a request names; absent or blank is chat (Space.parse)."""
    if value is None or (isinstance(value, str) and not value.strip()):
        return SPACE_CHAT
    if value in (SPACE_CHAT, SPACE_BUILD):
        return value
    raise Refused(400, "SPACE_INVALID", space=value if isinstance(value, str) else json.dumps(value))


def space_fields(space: str) -> dict:
    return {"space": SPACE_BUILD} if space == SPACE_BUILD else {}


def decode_cursor(raw, keys: Iterable[str]) -> Optional[dict]:
    """A listing cursor as the client sent it back, or None to start at the top:
    absent, unreadable or from another listing (its keys aren't `keys`)."""
    if not isinstance(raw, str) or not raw.strip():
        return None
    try:
        value = json.loads(raw)
    except ValueError:
        return None
    if not isinstance(value, dict) or set(value) != set(keys) or not all(isinstance(v, str) for v in value.values()):
        return None
    return value


def encode_cursor(row: dict, keys: Iterable[str]) -> str:
    return json.dumps({k: str(row.get(k) or "") for k in keys}, separators=(",", ":"))


def page(rows: list[dict], keys: tuple[str, ...], size: int, cursor, *, descending: bool = True,
         keep: Callable[[dict], bool] = lambda _row: True) -> tuple[list[dict], Optional[str]]:
    """One page of `rows` ordered by `keys` (the last key breaks ties), after the
    cursor's position; the next cursor when more rows follow."""
    def order(row):
        return tuple(str(row.get(k) or "") for k in keys)

    ordered = sorted((r for r in rows if keep(r)), key=order, reverse=descending)
    after = decode_cursor(cursor, keys)
    if after is not None:
        mark = tuple(after[k] for k in keys)
        ordered = [r for r in ordered if (order(r) < mark if descending else order(r) > mark)]
    chunk = ordered[:size]
    more = len(ordered) > size
    return chunk, (encode_cursor(chunk[-1], keys) if more and chunk else None)


def tombstone(storage, account_id: str, table: str, item_id: str, deleted_at: Optional[str] = None,
              kept: Optional[dict] = None, space: Optional[str] = None, last: Optional[str] = None) -> str:
    """Records that the partition's `table` row `item_id` was deleted, for sync
    to carry to the account's other devices. The row itself is gone; `kept` is
    what sync restores when the account's other side refuses the delete (a
    part another person's instruction places): the latest row and its followers. A deletion now is later
    than `last`, the time the row had."""
    stamp = deleted_at or later_than(last)
    row = {"tombstoneKey": f"{table}#{item_id}", "table": table, "itemId": item_id, "deletedAt": stamp, "updatedAt": stamp}
    if kept:
        row["kept"] = kept
    row.update(space_fields(space or SPACE_CHAT))
    storage.put_item(account_id, TOMBSTONES, row)
    return stamp


def forget_tombstone(storage, account_id: str, table: str, item_id: str) -> None:
    storage.delete_item(account_id, TOMBSTONES, {"tombstoneKey": f"{table}#{item_id}"})


def json_or_none(text):
    """A JSON column as its value, or None when it is absent or doesn't parse."""
    if not isinstance(text, str) or not text:
        return None
    try:
        return json.loads(text)
    except ValueError:
        return None
