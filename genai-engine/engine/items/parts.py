"""Parts (PartService, PartVersionAdapter, PartFollowerRepository,
PartRenderCascade): named pieces of prompt text with their own versions,
placed in instructions by id.

A Parts row is one version: partKey "{partId}#{version:010d}", partId,
version, creator, name, text, createdAt, updatedAt; `role`, `visibility` and
`creatorName` when the partition holds someone else's part. A PartFollowers
row says an instruction places a part: followerKey "{partId}#{instructionId}",
partId, instructionId, mode ("latest" or "pinned"), pinnedVersion, createdAt,
updatedAt, failedCode (the code its last re-render was refused with).

A part's commit re-renders, in the same call, every instruction of the
partition that follows it at latest, each as a version of its own
(PART_UPDATED); pinned followers stay as they are.
"""
import json
import logging
import uuid
from typing import Optional

from items import common, versions
from items.common import Refused

logger = logging.getLogger(__name__)

TABLE = "Parts"
FOLLOWERS = "PartFollowers"
TYPE = "parts"
OWNER, EDIT, VIEW = "OWNER", "EDIT", "VIEW"
ID_PREFIX = "PRT-"
MAX_NAME_CHARS = 200
MAX_TEXT_CHARS = 350_000
DEFAULT_PAGE, MAX_PAGE = 50, 200
MODE_LATEST, MODE_PINNED = "latest", "pinned"
SCOPES = ("mine", "shared", "library", "all")


def new_id() -> str:
    # A bare UUIDv4: the Mac's id until sync maps it (design rule 33); the server's own ids carry ID_PREFIX.
    return str(uuid.uuid4())


def validated(name: str, text: str) -> tuple[str, str]:
    """`name` trimmed and `text`, when they make a part (PartService.validated)."""
    clean = name.strip()
    if not clean:
        raise Refused(400, "PART_NAME_BLANK")
    if len(clean) > MAX_NAME_CHARS:
        raise Refused(400, "PART_NAME_TOO_LONG", max=MAX_NAME_CHARS)
    if not text.strip():
        raise Refused(400, "PART_TEXT_BLANK")
    if len(text) > MAX_TEXT_CHARS:
        raise Refused(400, "PART_TEXT_TOO_LONG", max=MAX_TEXT_CHARS)
    return clean, text


# --- rows -------------------------------------------------------------------

def row_key(part_id: str, version: int) -> str:
    return f"{part_id}#{int(version):010d}"


def rows_of(storage, account_id: str, part_id: str) -> list[dict]:
    return storage.query(account_id, TABLE, prefix=f"{part_id}#") if part_id else []


def latest_row(storage, account_id: str, part_id: str) -> Optional[dict]:
    if not part_id:
        return None
    found = storage.query(account_id, TABLE, prefix=f"{part_id}#", newest_first=True, limit=1)
    return found[0] if found else None


def version_row(storage, account_id: str, part_id: str, version: int) -> Optional[dict]:
    return storage.get_item(account_id, TABLE, {"partKey": row_key(part_id, version)})


def latest_seen(storage, account_id: str, part_id: str) -> Optional[dict]:
    """The part's latest version when the partition can see it: on the Mac, when it holds it."""
    return latest_row(storage, account_id, part_id)


def version_seen(storage, account_id: str, part_id: str, version: int) -> Optional[dict]:
    return version_row(storage, account_id, part_id, version) if latest_seen(storage, account_id, part_id) else None


def role_of(row: dict, account_id: str) -> str:
    if row.get("creator") == account_id:
        return OWNER
    return row.get("role") if row.get("role") in (EDIT, VIEW) else VIEW


def visibility_of(row: dict, account_id: str) -> str:
    kept = row.get("visibility")
    if kept in ("private", "shared", "public"):
        return kept
    return "private" if row.get("creator") == account_id else "shared"


def _write_row(storage, account_id: str, row: dict) -> dict:
    stamp = common.now_iso()
    item = {k: v for k, v in row.items() if v is not None}
    item.setdefault("createdAt", stamp)
    item["updatedAt"] = stamp
    item["partKey"] = row_key(item["partId"], item["version"])
    storage.put_item(account_id, TABLE, item)
    return item


def _kept(current: Optional[dict]) -> dict:
    """What a next version keeps of someone else's part: the role and how it was shared."""
    return {k: current[k] for k in ("role", "visibility", "creatorName") if current and current.get(k)}


def write_first(storage, account_id: str, part_id: str, creator: str, name: str, text: str, *,
                from_instruction: Optional[str] = None) -> dict:
    """v1 of a new part and its CREATED version (from the instruction it was made in)."""
    row = _write_row(storage, account_id, {"partId": part_id, "version": 1, "creator": creator, "name": name,
                                           "text": text})
    versions.put_version(storage, account_id, TYPE, part_id, version=1, owner_id=creator, author_id=creator,
                         reason=versions.CREATED, snapshot=snapshot_of(row), created_at=row["createdAt"],
                         details={"fromInstruction": from_instruction} if from_instruction else None)
    common.forget_tombstone(storage, account_id, TABLE, part_id)
    return row


def snapshot_of(row: dict) -> dict:
    return {"name": row.get("name") or "", "text": row.get("text") or ""}


def snapshot_from(value) -> dict:
    if not isinstance(value, dict):
        raise Refused(400, "VERSION_DRAFT_INVALID", problem="it is not a part")
    name, text = value.get("name"), value.get("text")
    name = "" if name is None else name
    text = "" if text is None else text
    if not isinstance(name, str) or not isinstance(text, str):
        raise Refused(400, "VERSION_DRAFT_INVALID", problem="it is not a part")
    return {"name": name, "text": text}


def response_of(row: dict, account_id: str, *, draft: Optional[dict] = None) -> dict:
    """PartResponse."""
    return {"id": row["partId"], "version": int(row.get("version") or 0), "name": row.get("name") or "",
            "text": row.get("text") or "", "role": role_of(row, account_id), "creatorId": row.get("creator") or "",
            "creatorName": row.get("creatorName"), "visibility": visibility_of(row, account_id),
            "createdAt": row.get("createdAt"), "updatedAt": row.get("updatedAt"), "draft": draft}


def _draft_info(draft: Optional[dict]) -> Optional[dict]:
    return {"baseVersion": int(draft.get("baseVersion") or 0), "updatedAt": draft.get("updatedAt") or ""} \
        if draft else None


# --- the followers index ------------------------------------------------------

def follower_key(part_id: str, instruction_id: str) -> str:
    return f"{part_id}#{instruction_id}"


def place(storage, account_id: str, part_id: str, instruction_id: str, version: Optional[int], stamp: str) -> None:
    """The instruction places the part, following its latest or pinned to `version`."""
    key = {"followerKey": follower_key(part_id, instruction_id)}
    current = storage.get_item(account_id, FOLLOWERS, key) or {}
    row = {**key, "partId": part_id, "instructionId": instruction_id,
           "mode": MODE_LATEST if version is None else MODE_PINNED, "createdAt": current.get("createdAt") or stamp,
           "updatedAt": stamp}
    if version is not None:
        row["pinnedVersion"] = int(version)
    if current.get("failedCode"):
        row["failedCode"] = current["failedCode"]
    storage.put_item(account_id, FOLLOWERS, row)


def unplace(storage, account_id: str, part_id: str, instruction_id: str) -> None:
    storage.delete_item(account_id, FOLLOWERS, {"followerKey": follower_key(part_id, instruction_id)})


def followers_of(storage, account_id: str, part_id: str) -> list[dict]:
    """The instructions that place the part, oldest placement first."""
    rows = storage.query(account_id, FOLLOWERS, prefix=f"{part_id}#") if part_id else []
    return sorted(rows, key=lambda r: (r.get("createdAt") or "", r.get("instructionId") or ""))


def forget_instruction(storage, account_id: str, instruction_id: str) -> None:
    for row in storage.query(account_id, FOLLOWERS):
        if row.get("instructionId") == instruction_id:
            storage.delete_item(account_id, FOLLOWERS, {"followerKey": row["followerKey"]})


def _mark_failed(storage, account_id, part_id, instruction_id, code: Optional[str]) -> None:
    key = {"followerKey": follower_key(part_id, instruction_id)}
    row = storage.get_item(account_id, FOLLOWERS, key)
    if row is None or row.get("failedCode") == code:
        return
    row = {k: v for k, v in row.items() if k != "failedCode"}
    if code:
        row["failedCode"] = code
    storage.put_item(account_id, FOLLOWERS, row)


# --- the re-render cascade (PartRenderCascade) --------------------------------

def cascade(storage, account_id: str, part_id: str, to: int, author_id: str, only: Optional[str] = None) -> list[str]:
    """The part's v`to` re-rendered into each instruction (`only` one) that follows it at
    latest, oldest placement first, each as a version of its own (PART_UPDATED,
    by the part's committer, details partId, from, to and by). One already at
    that version is left as it is; one whose render is refused keeps its text
    and the code, on its followers row."""
    from items import instructions

    done = []
    for follower in followers_of(storage, account_id, part_id):
        if follower.get("mode") != MODE_LATEST or only not in (None, follower["instructionId"]):
            continue
        instruction_id = follower["instructionId"]
        latest = instructions.latest_row(storage, account_id, instruction_id)
        if latest is None:
            unplace(storage, account_id, part_id, instruction_id)
            continue
        snapshot = instructions.snapshot_of(latest)
        rendered = snapshot["frozen"].get(part_id)
        if rendered is not None and rendered["version"] >= to:
            _mark_failed(storage, account_id, part_id, instruction_id, None)
            continue
        stale = {**snapshot, "frozen": {k: v for k, v in snapshot["frozen"].items() if k != part_id}}
        details = {"partId": part_id, "from": "" if rendered is None else str(rendered["version"]), "to": str(to),
                   "by": author_id}
        try:
            versions.commit_system(storage, account_id, instructions.TYPE, instruction_id, stale, author_id=author_id,
                                   reason=versions.PART_UPDATED, details=details)
        except Refused as refused:
            logger.warning("Re-render of %s for part %s v%s refused (%s)", instruction_id, part_id, to, refused.code)
            _mark_failed(storage, account_id, part_id, instruction_id, refused.code)
            continue
        _mark_failed(storage, account_id, part_id, instruction_id, None)
        done.append(instruction_id)
    return done


def freeze(storage, account_id: str, instruction_id: str, part_id: str, author_id: str) -> None:
    """The instruction's box of the part turned into the text it last rendered
    with (PART_REMOVED): the part is being deleted."""
    from items import instructions

    latest = instructions.latest_row(storage, account_id, instruction_id)
    if latest is None:
        return
    snapshot = instructions.snapshot_of(latest)
    text = (snapshot["frozen"].get(part_id) or {}).get("text") or ""
    blocks = instructions.part_as_text(snapshot["blocks"], part_id, text)
    frozen = {k: v for k, v in snapshot["frozen"].items() if k != part_id}
    versions.commit_system(storage, account_id, instructions.TYPE, instruction_id,
                           {**snapshot, "blocks": blocks, "frozen": frozen}, author_id=author_id,
                           reason=versions.PART_REMOVED, details={"partId": part_id})


# --- the versioning adapter (PartVersionAdapter) ------------------------------

def unpublished_draft(storage, account_id: str, part_id: str) -> Optional[dict]:
    if latest_row(storage, account_id, part_id) is not None:
        return None
    draft = versions.get_draft(storage, account_id, TYPE, part_id)
    return draft if draft is not None and int(draft.get("baseVersion") or 0) == 0 else None


class PartsAdapter:
    type = TYPE

    def published(self, storage, account_id, item_id):
        row = latest_row(storage, account_id, item_id)
        if row is None:
            if unpublished_draft(storage, account_id, item_id) is None:
                return None
            return versions.Published(owner_id=account_id, version=0, snapshot={"name": "", "text": ""}, editable=True)
        return versions.Published(owner_id=row.get("creator") or account_id, version=int(row.get("version") or 1),
                                  snapshot=snapshot_of(row), editable=role_of(row, account_id) != VIEW,
                                  created_at=row.get("createdAt"))

    def normalize(self, snapshot):
        draft = snapshot_from(snapshot)
        if len(draft["name"].strip()) > MAX_NAME_CHARS:
            raise Refused(400, "PART_NAME_TOO_LONG", max=MAX_NAME_CHARS)
        if len(draft["text"]) > MAX_TEXT_CHARS:
            raise Refused(400, "PART_TEXT_TOO_LONG", max=MAX_TEXT_CHARS)
        return draft

    def publish(self, storage, account_id, item_id, published, snapshot, version, *, author_id):
        draft = snapshot_from(snapshot)
        name, text = validated(draft["name"], draft["text"])
        current = None
        if published is not None and published.version > 0:
            current = version_row(storage, account_id, item_id, published.version)
            if current is None:
                raise Refused(400, "VERSION_ITEM_NOT_FOUND")
        creator = (current or {}).get("creator") or author_id
        row = _write_row(storage, account_id, {"partId": item_id, "version": version, "creator": creator,
                                               "name": name, "text": text, **_kept(current)})
        common.forget_tombstone(storage, account_id, TABLE, item_id)
        return snapshot_of(row)

    def after_commit(self, storage, account_id, item_id, version):
        cascade(storage, account_id, item_id, version, account_id)

    def render(self, storage, account_id, snapshot):
        shown = snapshot_from(snapshot)
        return f"{shown['name']}\n\n{shown['text']}"

    def legacy_versions(self, storage, account_id, item_id, published):
        return [{"version": int(r.get("version") or 1), "ownerId": r.get("creator") or account_id,
                 "authorId": r.get("creator") or account_id, "createdAt": r.get("createdAt"),
                 "snapshot": snapshot_of(r)} for r in rows_of(storage, account_id, item_id)]


ADAPTER = PartsAdapter()
versions.register(ADAPTER)


# --- the API ------------------------------------------------------------------

def create(storage, account_id: str, body) -> dict:
    """POST /part {name, text, fromInstructionId?}: v1 of a new part, private."""
    if not isinstance(body, dict) or not isinstance(body.get("name"), str) or not isinstance(body.get("text"), str) \
            or (body.get("fromInstructionId") is not None and not isinstance(body.get("fromInstructionId"), str)):
        raise Refused(400, "INVALID_REQUEST_FORMAT")
    name, text = validated(body["name"], body["text"])
    with versions._LOCK:
        row = write_first(storage, account_id, new_id(), account_id, name, text,
                          from_instruction=body.get("fromInstructionId") or None)
    return response_of(row, account_id)


def start_draft(storage, account_id: str, body) -> dict:
    """POST /part/draft {name?, text?}: a new part, its author's draft alone (version 0)."""
    body = body if isinstance(body, dict) else {}
    part_id = new_id()
    versions.start_draft(storage, account_id, TYPE, part_id,
                         {"name": body.get("name") or "", "text": body.get("text") or ""})
    return {"id": part_id}


def listing(storage, account_id: str, *, scope=None, cursor=None, limit=None) -> dict:
    """GET /parts?scope=mine&cursor=&limit=: the partition's own parts, newest
    first, its new ones only a draft holds included. The people a part is
    shared with and the Library are the cloud's: those scopes are left to the
    app (ENGINE_ROUTE_UNKNOWN), as the TypeScript facade forwarded them."""
    raw = scope.strip().lower() if isinstance(scope, str) and scope.strip() else "mine"
    if raw not in SCOPES:
        raise Refused(400, "PART_SCOPE_UNKNOWN", scope=scope or "")
    if raw != "mine":
        raise Refused(404, "ENGINE_ROUTE_UNKNOWN")
    if cursor is None or cursor == "":
        start = 0
    elif str(cursor).isdigit():
        start = int(cursor)
    else:
        raise Refused(400, "INVALID_REQUEST")
    try:
        size = int(limit) if limit is not None and str(limit).strip() else DEFAULT_PAGE
    except ValueError:
        size = DEFAULT_PAGE
    size = max(1, min(MAX_PAGE, size))
    drafts = versions.draft_ids(storage, account_id, TYPE)
    latest = {}
    for row in storage.query(account_id, TABLE):
        latest[row["partId"]] = row
    listed = [r for r in latest.values() if role_of(r, account_id) == OWNER]
    entries = [response_of(r, account_id, draft=_draft_info(drafts.get(r["partId"]))) for r in listed]
    for part_id, draft in drafts.items():
        if part_id in latest or int(draft.get("baseVersion") or 0) != 0:
            continue
        snap = common.json_or_none(draft.get("snapshot"))
        try:
            snap = snapshot_from(snap)
        except Refused:
            continue
        entries.append({"id": part_id, "version": 0, "name": snap["name"], "text": snap["text"], "role": OWNER,
                        "creatorId": account_id, "creatorName": None, "visibility": "private", "createdAt": None,
                        "updatedAt": draft.get("updatedAt"), "draft": _draft_info(draft)})
    entries.sort(key=lambda e: e["id"])
    entries.sort(key=lambda e: e.get("updatedAt") or e.get("createdAt") or "", reverse=True)
    return {"parts": entries[start:start + size], "nextCursor": str(start + size) if start + size < len(entries) else None}


def get(storage, account_id: str, part_id: Optional[str]) -> dict:
    """GET /parts/{partId}: its latest version."""
    row = latest_seen(storage, account_id, part_id or "")
    if row is None:
        raise Refused(404, "PART_NOT_FOUND", name=part_id or "")
    return response_of(row, account_id)


def get_version(storage, account_id: str, part_id: Optional[str], version) -> dict:
    """GET /parts/{partId}/version?version=: one version, with the partition's access to the part."""
    try:
        number = int(str(version).strip()) if version is not None else None
    except ValueError:
        number = None
    if number is None:
        raise common.missing("version")
    latest = latest_seen(storage, account_id, part_id or "")
    row = version_row(storage, account_id, part_id, number) if latest else None
    if row is None:
        raise Refused(404, "PART_NOT_FOUND", name=part_id or "")
    return {**response_of(row, account_id), "role": role_of(latest, account_id),
            "visibility": visibility_of(latest, account_id)}


def followers(storage, account_id: str, part_id: Optional[str]) -> dict:
    """GET /parts/{partId}/followers: the instructions here that place it, and how."""
    from items import instructions

    if latest_seen(storage, account_id, part_id or "") is None:
        raise Refused(404, "PART_NOT_FOUND", name=part_id or "")
    shown, failed, hidden = [], [], 0
    for row in followers_of(storage, account_id, part_id):
        found = instructions.latest_for(storage, account_id, row["instructionId"])
        if found is None:
            hidden += 1
            continue
        name = found[0].get("name") or ""
        shown.append({"instructionId": row["instructionId"], "name": name, "mode": row.get("mode") or MODE_LATEST,
                      "pinnedVersion": row.get("pinnedVersion")})
        if row.get("failedCode"):
            failed.append({"instructionId": row["instructionId"], "name": name, "code": row["failedCode"]})
    return {"followers": shown, "hidden": hidden, "failed": failed}


def delete(storage, account_id: str, part_id: Optional[str], *, freeze_own: bool = False) -> None:
    """DELETE /parts/{partId}?freezeOwn=: only its creator may. While instructions
    place it, 409 PART_IN_USE (the names, the count, how many can't be edited
    here), unless `freeze_own` and every one can be: each then gets a version
    with the box turned into its text (PART_REMOVED)."""
    from items import instructions

    latest = latest_row(storage, account_id, part_id or "")
    if latest is None:
        raise Refused(404, "PART_NOT_FOUND", name=part_id or "")
    if latest.get("creator") != account_id:
        raise Refused(403, "PART_DELETE_FORBIDDEN")
    with versions._LOCK:
        placed = followers_of(storage, account_id, part_id)
        if placed:
            seen = []
            for row in placed:
                found = instructions.latest_for(storage, account_id, row["instructionId"])
                seen.append((found[0].get("name") or "", found[1] != instructions.VIEW and found[2] == account_id)
                            if found else None)
            blocking = [s for s in seen if s is None or not s[1]]
            if blocking or not freeze_own:
                names = ", ".join(s[0] for s in (blocking or seen) if s is not None)
                raise Refused(409, "PART_IN_USE", names=names, count=len(placed), blocking=len(blocking))
            for row in placed:
                freeze(storage, account_id, row["instructionId"], part_id, account_id)
        kept = {"row": latest, "followers": followers_of(storage, account_id, part_id)}
        for row in rows_of(storage, account_id, part_id):
            storage.delete_item(account_id, TABLE, {"partKey": row["partKey"]})
        versions.delete_all(storage, account_id, TYPE, part_id)
        for row in followers_of(storage, account_id, part_id):
            unplace(storage, account_id, part_id, row["instructionId"])
        common.tombstone(storage, account_id, TABLE, part_id, kept=kept)


# --- the import of the Mac app's Build store ------------------------------------

def import_build_store(src, storage) -> int:
    """build_parts (+ _versions, _drafts) and build_part_followers into Parts rows
    (one per kept version), EntityVersions rows and drafts, and PartFollowers.
    Ids and partitions are kept; a deleted part becomes a tombstone; a row the
    engine has is never overwritten."""
    from items import build_rows as build_import

    count = 0
    kept_versions: dict[tuple, dict] = {}
    for v in build_import._rows(src, "build_part_versions", "account_id, part_id, version"):
        kept_versions.setdefault((v["account_id"], v["part_id"]), {})[int(v["version"])] = v
    for row in build_import._rows(src, "build_parts"):
        account, part_id = row["account_id"], row["id"]
        if row["deleted_at"]:
            build_import._tombstone_new(storage, account, TABLE, part_id, row["deleted_at"])
            continue
        latest = build_import._json(row["snapshot_json"], {}) or {}
        role = row["role"] if row["role"] in (EDIT, VIEW) else OWNER
        creator = account if role == OWNER else (latest.get("creatorId") or "")
        extra = {k: latest.get(k) for k in ("visibility", "creatorName") if latest.get(k) and role != OWNER}
        if role != OWNER:
            extra["role"] = role
        records = kept_versions.get((account, part_id), {})
        version = int(row["version"] or 0)
        for number, v in sorted(records.items()):
            record = build_import._json(v["record_json"], {}) or {}
            try:
                snap = snapshot_from(record.get("snapshot"))
            except Refused:
                continue
            item = {"partKey": row_key(part_id, number), "partId": part_id, "version": number, "creator": creator,
                    "name": snap["name"], "text": snap["text"], "createdAt": v["created_at"],
                    "updatedAt": v["created_at"], **extra}
            count += build_import.put_new(storage, account, TABLE, {"partKey": item["partKey"]}, item)
            if storage.get_item(account, versions.TABLE,
                                {"versionKey": versions.version_key(TYPE, part_id, number)}) is None:
                versions.put_version(storage, account, TYPE, part_id, version=number, owner_id=creator or account,
                                     author_id=record.get("authorId") or creator or account,
                                     reason=record.get("reason") or versions.BASELINE, snapshot=snap,
                                     created_at=v["created_at"], message=record.get("message"),
                                     details=record.get("details") if isinstance(record.get("details"), dict) else None,
                                     author_name=record.get("authorName"))
        if version >= 1 and version not in records:
            item = {"partKey": row_key(part_id, version), "partId": part_id, "version": version, "creator": creator,
                    "name": row["name"] or latest.get("name") or "",
                    "text": latest.get("text") if isinstance(latest.get("text"), str) else "",
                    "createdAt": latest.get("createdAt") or row["created_at"],
                    "updatedAt": latest.get("updatedAt") or row["updated_at"], **extra}
            count += build_import.put_new(storage, account, TABLE, {"partKey": item["partKey"]}, item)
    for d in build_import._rows(src, "build_part_drafts"):
        draft = build_import._json(d["draft_json"], {}) or {}
        key = {"versionKey": versions.draft_key(TYPE, d["part_id"])}
        if not isinstance(draft.get("rev"), int) or not isinstance(draft.get("baseVersion"), int) \
                or storage.get_item(d["account_id"], versions.TABLE, key) is not None:
            continue
        try:
            snapshot = ADAPTER.normalize(draft.get("snapshot"))
        except Refused:
            continue
        storage.put_item(d["account_id"], versions.TABLE, {
            **key, "entityKey": versions.entity_key(TYPE, d["part_id"]), "type": TYPE, "entityId": d["part_id"],
            "authorId": d["account_id"], "baseVersion": draft["baseVersion"], "rev": draft["rev"],
            "updatedAt": d["updated_at"], "snapshot": json.dumps(snapshot, separators=(",", ":")),
            **({"restoredFrom": draft["restoredFrom"]} if isinstance(draft.get("restoredFrom"), int) else {})})
    for f in build_import._rows(src, "build_part_followers"):
        key = {"followerKey": follower_key(f["part_id"], f["instruction_id"])}
        item = {**key, "partId": f["part_id"], "instructionId": f["instruction_id"],
                "mode": MODE_PINNED if f["mode"] == MODE_PINNED else MODE_LATEST,
                "createdAt": f["updated_at"], "updatedAt": f["updated_at"]}
        if f["pinned_version"] is not None:
            item["pinnedVersion"] = int(f["pinned_version"])
        build_import.put_new(storage, f["account_id"], FOLLOWERS, key, item)
    return count
