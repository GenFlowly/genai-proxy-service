"""The one versioning system for every kind of item (VersioningService,
EntityVersionRepository): drafts that save as a person edits, Commit that
turns a draft into the next frozen version and the published copy at once,
history, Compare and Restore.

An item module registers an Adapter at import. Rows live in EntityVersions,
key `versionKey`: "{type}#{entityId}#V#{version:010d}" for a version,
"{type}#{entityId}#DRAFT" for the partition's draft (on the Mac the
partition is the person). Attribute names are the repository's.
"""
import json
import secrets
import threading
from dataclasses import dataclass
from typing import Optional, Protocol

from items import common
from items.common import Refused

TABLE = "EntityVersions"
MAX_MESSAGE_CHARS = 500
MAX_PAGE = 100
DEFAULT_PAGE = 50
MAX_SNAPSHOT_CHARS = 350_000

BASELINE = "BASELINE"
CREATED = "CREATED"
COMMITTED = "COMMITTED"
RESTORED = "RESTORED"
PART_UPDATED = "PART_UPDATED"
PART_REMOVED = "PART_REMOVED"

PROXY_TYPE_NAMES = {"agents": "AGENT", "instructions": "INSTRUCTION", "memories": "MEMORY", "parts": "PART"}

_LOCK = threading.RLock()


@dataclass
class Published:
    owner_id: str
    version: int
    snapshot: dict
    editable: bool
    created_at: Optional[str] = None


class Adapter(Protocol):
    """What one kind of item tells the versioning system about itself. Optional
    hooks, read with getattr: `discarded(storage, account_id, item_id, published)`
    (a new item's draft was discarded: the item goes), `published_for_system`
    and `republish` (a change the system makes, e.g. a part re-rendered),
    `after_commit(storage, account_id, item_id, version)` (work that follows a
    commit, outside its writes) and `legacy_versions(storage, account_id,
    item_id, published)` (the versions it had before this system kept them, as
    dicts of version, ownerId, authorId, createdAt, snapshot)."""
    type: str

    def published(self, storage, account_id: str, item_id: str) -> Optional[Published]: ...

    def normalize(self, snapshot) -> dict: ...

    def publish(self, storage, account_id: str, item_id: str, published: Optional[Published],
                snapshot: dict, version: int, *, author_id: str) -> dict: ...

    def render(self, storage, account_id: str, snapshot: dict) -> str: ...

    def comparable(self, snapshot: dict) -> dict: ...

    def restorable(self, snapshot: dict) -> dict: ...


ADAPTERS: dict = {}


def register(adapter) -> None:
    ADAPTERS[adapter.type] = adapter


def adapter(type_: str):
    found = ADAPTERS.get(type_)
    if found is None:
        raise Refused(400, "VERSION_TYPE_UNKNOWN", type=type_)
    return found


def entity_key(type_: str, item_id: str) -> str:
    """The repository's `entityKey`: "<TYPE>#<id>"."""
    return f"{PROXY_TYPE_NAMES.get(type_, type_.upper())}#{item_id}"


def version_key(type_: str, item_id: str, version: int) -> str:
    return f"{type_}#{item_id}#V#{int(version):010d}"


def draft_key(type_: str, item_id: str) -> str:
    return f"{type_}#{item_id}#DRAFT"


def canonical(value) -> str:
    """`value` with object keys sorted, so two snapshots compare by content."""
    return json.dumps(value, sort_keys=True, separators=(",", ":"), ensure_ascii=False)


def _comparable(adp, snapshot):
    fn = getattr(adp, "comparable", None)
    return fn(snapshot) if fn else snapshot


def _restorable(adp, snapshot):
    fn = getattr(adp, "restorable", None)
    return fn(snapshot) if fn else snapshot


# --- rows -------------------------------------------------------------------

def get_version(storage, account_id: str, type_: str, item_id: str, version: int) -> Optional[dict]:
    return storage.get_item(account_id, TABLE, {"versionKey": version_key(type_, item_id, version)})


def versions_of(storage, account_id: str, type_: str, item_id: str) -> list[dict]:
    """Every version row of the item, newest first."""
    return storage.query(account_id, TABLE, prefix=f"{type_}#{item_id}#V#", newest_first=True)


def get_draft(storage, account_id: str, type_: str, item_id: str) -> Optional[dict]:
    return storage.get_item(account_id, TABLE, {"versionKey": draft_key(type_, item_id)})


def draft_ids(storage, account_id: str, type_: str) -> dict[str, dict]:
    """The partition's drafts of `type_` items, by item id."""
    return {r["entityId"]: r for r in storage.query(account_id, TABLE, prefix=f"{type_}#")
            if r.get("versionKey", "").endswith("#DRAFT") and r.get("entityId")}


def put_version(storage, account_id: str, type_: str, item_id: str, *, version: int, owner_id: str, author_id: str,
                reason: str, snapshot, created_at: Optional[str] = None, message: Optional[str] = None,
                details: Optional[dict] = None, author_name: Optional[str] = None) -> dict:
    row = {"versionKey": version_key(type_, item_id, version), "entityKey": entity_key(type_, item_id),
           "type": type_, "entityId": item_id, "version": int(version), "ownerId": owner_id, "authorId": author_id,
           "createdAt": created_at or common.now_iso(), "reason": reason,
           "snapshot": snapshot if isinstance(snapshot, str) else json.dumps(snapshot, separators=(",", ":"))}
    if message and message.strip():
        row["message"] = message
    if details:
        row["details"] = {k: str(v) for k, v in details.items()}
    if author_name:
        row["authorName"] = author_name
    storage.put_item(account_id, TABLE, row)
    return row


def _new_rev() -> int:
    """Names one save of a draft. Drawn, not counted: a window can hold the number of a draft that was
    published or discarded since, and no later draft of the item may get that number again. Above the
    numbers that drafts used to count from 1, and below 2^53, which the page reads exactly."""
    return 2**32 + secrets.randbelow(2**53 - 2**32)


def _save_draft(storage, account_id, type_, item_id, base_version, snapshot, expected_rev, restored_from=None) -> dict:
    current = get_draft(storage, account_id, type_, item_id)
    if (current or {}).get("rev") != expected_rev:
        raise Refused(409, "VERSION_DRAFT_CHANGED")
    row = {"versionKey": draft_key(type_, item_id), "entityKey": entity_key(type_, item_id), "type": type_,
           "entityId": item_id, "authorId": account_id, "baseVersion": int(base_version),
           "rev": _new_rev(), "updatedAt": common.now_iso(),
           "snapshot": snapshot if isinstance(snapshot, str) else json.dumps(snapshot, separators=(",", ":"))}
    if restored_from is not None:
        row["restoredFrom"] = int(restored_from)
    storage.put_item(account_id, TABLE, row)
    return row


def _delete_draft(storage, account_id, type_, item_id) -> None:
    storage.delete_item(account_id, TABLE, {"versionKey": draft_key(type_, item_id)})


def delete_all(storage, account_id: str, type_: str, item_id: str) -> int:
    """Every version and the draft of one item (the item was deleted)."""
    rows = storage.query(account_id, TABLE, prefix=f"{type_}#{item_id}#")
    for r in rows:
        storage.delete_item(account_id, TABLE, {"versionKey": r["versionKey"]})
    return len(rows)


def _parse(text):
    if not isinstance(text, str):
        return text
    try:
        return json.loads(text)
    except ValueError:
        raise Refused(400, "VERSION_DRAFT_INVALID", problem="it is not JSON")


# --- shapes -----------------------------------------------------------------

def summary_of(row: dict) -> dict:
    return {"version": int(row.get("version") or 0), "createdAt": row.get("createdAt") or "",
            "authorId": row.get("authorId") or "", "authorName": row.get("authorName"),
            "reason": row.get("reason") or "", "message": row.get("message"), "details": row.get("details") or {}}


def draft_summary(row: dict) -> dict:
    return {"baseVersion": int(row.get("baseVersion") or 0), "rev": int(row.get("rev") or 0),
            "updatedAt": row.get("updatedAt") or "", "restoredFrom": row.get("restoredFrom")}


def _rebaseable(storage, account_id, type_, item_id, base: int, current: int) -> bool:
    """A draft from `base` commits onto `current` when every version since was a part re-rendered."""
    if base < 1 or base >= current:
        return False
    since = [r for r in versions_of(storage, account_id, type_, item_id) if base < int(r.get("version") or 0) <= current]
    return len(since) == current - base and all(r.get("reason") == PART_UPDATED for r in since)


def _draft_response(storage, account_id, type_, item_id, published: Published, draft: Optional[dict]) -> dict:
    return {"publishedVersion": published.version,
            "draft": draft_summary(draft) if draft else None,
            "snapshot": _parse(draft["snapshot"]) if draft else None,
            "rebaseable": bool(draft) and _rebaseable(storage, account_id, type_, item_id,
                                                      int(draft.get("baseVersion") or 0), published.version)}


# --- lookups ----------------------------------------------------------------

def _visible(storage, account_id, adp, item_id) -> Published:
    if not item_id:
        raise common.missing("entityId")
    found = adp.published(storage, account_id, item_id)
    if found is None:
        raise Refused(404, "VERSION_ITEM_NOT_FOUND")
    return found


def _editable(storage, account_id, adp, item_id) -> Published:
    found = _visible(storage, account_id, adp, item_id)
    if not found.editable:
        raise Refused(403, "VERSION_NOT_EDITABLE")
    return found


def adopt(storage, account_id: str, adp, item_id: str, published: Published) -> None:
    """Records the published copy as a BASELINE version the first time the
    system touches an item it didn't keep versions of, so numbers only go up."""
    if published.version == 0 or get_version(storage, account_id, adp.type, item_id, published.version):
        return
    legacy = getattr(adp, "legacy_versions", None)
    rows = legacy(storage, account_id, item_id, published) if legacy else None
    for row in rows or [{"version": published.version, "ownerId": published.owner_id, "authorId": published.owner_id,
                         "createdAt": published.created_at, "snapshot": published.snapshot}]:
        if get_version(storage, account_id, adp.type, item_id, row["version"]) is None:
            put_version(storage, account_id, adp.type, item_id, version=row["version"], owner_id=row["ownerId"],
                        author_id=row["authorId"], reason=BASELINE, snapshot=row["snapshot"],
                        created_at=row.get("createdAt"))


def _normalized_text(adp, snapshot) -> str:
    text = json.dumps(adp.normalize(snapshot), separators=(",", ":"))
    if len(text) > MAX_SNAPSHOT_CHARS:
        raise Refused(400, "VERSION_DRAFT_INVALID", problem="it is too large")
    return text


def _int_or_none(value, name):
    if value is None or (isinstance(value, str) and not value.strip()):
        return None
    if isinstance(value, bool):
        raise Refused(400, "INVALID_REQUEST_FORMAT")
    try:
        return int(value)
    except (TypeError, ValueError):
        raise Refused(400, "INVALID_REQUEST_FORMAT")


# --- the API ----------------------------------------------------------------

def history(storage, account_id: str, type_: str, item_id: str, *, before=None, limit=None) -> dict:
    """GET /versioning/{type}/{id}/versions?before=&limit=: newest first, with the draft."""
    adp = adapter(type_)
    published = _visible(storage, account_id, adp, item_id)
    with _LOCK:
        adopt(storage, account_id, adp, item_id, published)
    try:
        before_n = int(before) if before is not None and str(before).strip() else None
    except ValueError:
        before_n = None
    try:
        size = int(limit) if limit is not None and str(limit).strip() else DEFAULT_PAGE
    except ValueError:
        size = DEFAULT_PAGE
    size = max(1, min(MAX_PAGE, size))
    rows = [r for r in versions_of(storage, account_id, type_, item_id)
            if before_n is None or int(r.get("version") or 0) < before_n]
    shown = rows[:size]
    draft = get_draft(storage, account_id, type_, item_id) if published.editable else None
    return {"type": type_, "entityId": item_id, "publishedVersion": published.version,
            "versions": [summary_of(r) for r in shown],
            "nextBefore": int(shown[-1]["version"]) if len(rows) > size else None,
            "draft": draft_summary(draft) if draft else None}


def version(storage, account_id: str, type_: str, item_id: str, number) -> dict:
    """GET /versioning/{type}/{id}/versions/{version}: one version and the item as text."""
    adp = adapter(type_)
    published = _visible(storage, account_id, adp, item_id)
    try:
        n = int(number)
    except (TypeError, ValueError):
        raise common.missing("version")
    with _LOCK:
        adopt(storage, account_id, adp, item_id, published)
    row = get_version(storage, account_id, type_, item_id, n)
    if row is None:
        raise Refused(404, "VERSION_NOT_FOUND", version=n)
    snapshot = _parse(row.get("snapshot") or "null")
    return {"summary": summary_of(row), "snapshot": snapshot, "text": adp.render(storage, account_id, snapshot)}


def draft(storage, account_id: str, type_: str, item_id: str) -> dict:
    """GET /versioning/{type}/{id}/draft."""
    adp = adapter(type_)
    published = _visible(storage, account_id, adp, item_id)
    row = get_draft(storage, account_id, type_, item_id) if published.editable else None
    return _draft_response(storage, account_id, type_, item_id, published, row)


def start_draft(storage, account_id: str, type_: str, item_id: str, snapshot) -> dict:
    """The partition's draft of a new item: version 0 until its first commit."""
    adp = adapter(type_)
    text = _normalized_text(adp, snapshot)
    with _LOCK:
        saved = _save_draft(storage, account_id, type_, item_id, 0, text, None)
    return {"publishedVersion": 0, "draft": draft_summary(saved), "snapshot": _parse(saved["snapshot"]),
            "rebaseable": False}


def save_draft(storage, account_id: str, type_: str, item_id: str, body) -> dict:
    """PUT /versioning/{type}/{id}/draft {baseVersion, rev?, snapshot}."""
    adp = adapter(type_)
    if not isinstance(body, dict) or "snapshot" not in body:
        raise Refused(400, "INVALID_REQUEST_FORMAT")
    base = _int_or_none(body.get("baseVersion"), "baseVersion")
    if base is None:
        raise Refused(400, "INVALID_REQUEST_FORMAT")
    rev = _int_or_none(body.get("rev"), "rev")
    published = _editable(storage, account_id, adp, item_id)
    text = _normalized_text(adp, body.get("snapshot"))
    with _LOCK:
        adopt(storage, account_id, adp, item_id, published)
        current = get_draft(storage, account_id, type_, item_id)
        saved = _save_draft(storage, account_id, type_, item_id, base, text, rev, (current or {}).get("restoredFrom"))
        return _draft_response(storage, account_id, type_, item_id, published, saved)


def discard_draft(storage, account_id: str, type_: str, item_id: str, rev=None) -> dict:
    """DELETE /versioning/{type}/{id}/draft?rev=: discarding a new item's draft discards the item.
    A draft is there that the caller doesn't name: 409, it may be another window's."""
    adp = adapter(type_)
    expected = _int_or_none(rev, "rev")
    published = _editable(storage, account_id, adp, item_id)
    with _LOCK:
        current = get_draft(storage, account_id, type_, item_id)
        if current is not None and int(current.get("rev") or 0) != expected:
            raise Refused(409, "VERSION_DRAFT_CHANGED")
        _delete_draft(storage, account_id, type_, item_id)
        hook = getattr(adp, "discarded", None)
        if published.version == 0 and hook:
            hook(storage, account_id, item_id, published)
    return _draft_response(storage, account_id, type_, item_id, published, None)


def restore(storage, account_id: str, type_: str, item_id: str, body) -> dict:
    """POST /versioning/{type}/{id}/restore {version, rev?}: an older version into the draft."""
    adp = adapter(type_)
    if not isinstance(body, dict):
        raise Refused(400, "INVALID_REQUEST_FORMAT")
    number = _int_or_none(body.get("version"), "version")
    if number is None:
        raise Refused(400, "INVALID_REQUEST_FORMAT")
    rev = _int_or_none(body.get("rev"), "rev")
    published = _editable(storage, account_id, adp, item_id)
    with _LOCK:
        adopt(storage, account_id, adp, item_id, published)
        row = get_version(storage, account_id, type_, item_id, number)
        if row is None:
            raise Refused(404, "VERSION_NOT_FOUND", version=number)
        snapshot = _restorable(adp, _parse(row.get("snapshot") or "null"))
        saved = _save_draft(storage, account_id, type_, item_id, published.version, snapshot, rev, number)
        return _draft_response(storage, account_id, type_, item_id, published, saved)


def commit_draft(storage, account_id: str, type_: str, item_id: str, body, *, author_id: Optional[str] = None) -> dict:
    """POST /versioning/{type}/{id}/commit {rev, message?}: the draft becomes the next version."""
    adp = adapter(type_)
    if not isinstance(body, dict) or isinstance(body.get("rev"), bool) or not isinstance(body.get("rev"), int):
        raise Refused(400, "INVALID_REQUEST_FORMAT")
    raw = body.get("message")
    if raw is not None and not isinstance(raw, str):
        raise Refused(400, "INVALID_REQUEST_FORMAT")
    message = raw.strip() if isinstance(raw, str) and raw.strip() else None
    if message and len(message) > MAX_MESSAGE_CHARS:
        raise Refused(400, "VERSION_MESSAGE_TOO_LONG", max=MAX_MESSAGE_CHARS)
    author = author_id or account_id
    with _LOCK:
        published = _editable(storage, account_id, adp, item_id)
        row = get_draft(storage, account_id, type_, item_id)
        if row is None:
            raise Refused(400, "VERSION_NOTHING_TO_COMMIT", version=published.version)
        if int(row.get("rev") or 0) != body["rev"]:
            raise Refused(409, "VERSION_DRAFT_CHANGED")
        base = int(row.get("baseVersion") or 0)
        if base != published.version and not _rebaseable(storage, account_id, type_, item_id, base, published.version):
            raise Refused(409, "VERSION_CHANGED_SINCE_DRAFT", base=base, current=published.version)
        snapshot = _parse(row["snapshot"])
        created = published.version == 0
        if not created and canonical(_comparable(adp, snapshot)) == canonical(_comparable(adp, published.snapshot)):
            _delete_draft(storage, account_id, type_, item_id)
            raise Refused(400, "VERSION_NOTHING_TO_COMMIT", version=published.version)
        adopt(storage, account_id, adp, item_id, published)
        restored_from = row.get("restoredFrom")
        reason = CREATED if created else (RESTORED if restored_from is not None else COMMITTED)
        details = {"restoredFrom": str(restored_from)} if restored_from is not None else None
        nxt = _publish(storage, account_id, adp, item_id, published, snapshot, author_id=author, reason=reason,
                       message=message, details=details)
        _delete_draft(storage, account_id, type_, item_id)
    _after(adp, storage, account_id, item_id, nxt)
    return {"version": nxt}


def _publish(storage, account_id, adp, item_id, published: Optional[Published], snapshot, *, author_id, reason,
             message=None, details=None, system=False) -> int:
    nxt = (published.version if published else 0) + 1
    publish = getattr(adp, "republish", None) if system else None
    stored = (publish or adp.publish)(storage, account_id, item_id, published, snapshot, nxt, author_id=author_id)
    put_version(storage, account_id, adp.type, item_id, version=nxt,
                owner_id=published.owner_id if published else account_id, author_id=author_id, reason=reason,
                snapshot=stored if stored is not None else snapshot, message=message, details=details)
    return nxt


def _after(adp, storage, account_id, item_id, version: int) -> None:
    hook = getattr(adp, "after_commit", None)
    if hook:
        hook(storage, account_id, item_id, version)


def commit(storage, account_id: str, type_: str, item_id: str, snapshot, *, author_id: str, reason: str,
           message: Optional[str] = None, details: Optional[dict] = None) -> dict:
    """Commits `snapshot` as the item's next version without a draft (create,
    a save from an app that keeps none, fork, import): the publish and the
    version row in one step. A new item (none published) becomes v1; a
    snapshot the same as the published one commits nothing. Returns
    {"version": the version published afterwards, "snapshot": as stored,
    "committed": whether a version was made}."""
    adp = adapter(type_)
    normalized = adp.normalize(snapshot)
    with _LOCK:
        published = adp.published(storage, account_id, item_id)
        if published is not None and not published.editable:
            raise Refused(403, "VERSION_NOT_EDITABLE")
        if published is not None and published.version > 0 and \
                canonical(_comparable(adp, normalized)) == canonical(_comparable(adp, published.snapshot)):
            return {"version": published.version, "snapshot": published.snapshot, "committed": False}
        if published is not None:
            adopt(storage, account_id, adp, item_id, published)
        nxt = _publish(storage, account_id, adp, item_id, published, normalized, author_id=author_id, reason=reason,
                       message=message, details=details)
        stored = _parse(get_version(storage, account_id, type_, item_id, nxt)["snapshot"])
    _after(adp, storage, account_id, item_id, nxt)
    return {"version": nxt, "snapshot": stored, "committed": True}


def commit_system(storage, account_id: str, type_: str, item_id: str, snapshot, *, author_id: str, reason: str,
                  details: Optional[dict] = None) -> int:
    """Commits `snapshot` as the system's change on the owner's behalf (a part
    re-rendered into an instruction that follows it): nobody's editability is
    checked and no after-commit work runs. Returns the version published afterwards."""
    adp = adapter(type_)
    finder = getattr(adp, "published_for_system", None) or adp.published
    normalized = adp.normalize(snapshot)
    with _LOCK:
        published = finder(storage, account_id, item_id)
        if published is None:
            raise Refused(404, "VERSION_ITEM_NOT_FOUND")
        if canonical(normalized) == canonical(published.snapshot):
            return published.version
        adopt(storage, account_id, adp, item_id, published)
        return _publish(storage, account_id, adp, item_id, published, normalized, author_id=author_id, reason=reason,
                        details=details, system=True)
