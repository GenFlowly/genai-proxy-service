"""Instructions (InstructionService, InstructionVersionAdapter,
InstructionComposer, InstructionRenderer, InstructionUsageService).

An Instructions row is one version, as the proxy's repository writes it:
instructionKey "{instructionId}#{version:010d}", instructionId, creator,
name, instructions (the rendered text every reader uses), version, icon,
color, tags, category, blocks (JSON text, absent for one text block), frozen
(JSON text: the part text each part block rendered with), createdAt,
updatedAt; `role` when the partition holds someone else's instruction. A new
instruction is its author's draft alone (version 0, no row) until its first
commit makes v1.

Usage is derived from the partition's Message rows (the turn writes each
user message with instructionId) together with the recorded
InstructionUsageSeen/InstructionUsage rows (the proxy's, imported or synced):
both survive a turn path that records nothing.
"""
import json
import uuid
from typing import Optional

from items import common, versions
from items.common import Refused

TABLE = "Instructions"
USAGE = "InstructionUsage"
USAGE_SEEN = "InstructionUsageSeen"
TYPE = "instructions"
SYSTEM = "System"
OWNER, EDIT, VIEW = "OWNER", "EDIT", "VIEW"
ID_PREFIX = "INS-"
MAX_NAME_CHARS = 200
FALLBACK_NAME_CHARS = 60
MAX_USAGE_CONVERSATIONS = 50
RECENT_DEFAULT, RECENT_MAX = 3, 20
SEPARATOR = "\n\n"
_TRIM = " \t\r\n"


# --- blocks and the renderer (InstructionBlock, InstructionRenderer) ---------

def _text_field(block: dict, key: str) -> Optional[str]:
    value = block.get(key)
    return "" if value is None else value if isinstance(value, str) else None


def block_of(value) -> Optional[dict]:
    """A block from JSON, read leniently as the proxy does; None when it isn't one."""
    if not isinstance(value, dict):
        return None
    kind = value.get("type")
    if kind == "text":
        text = _text_field(value, "text")
        return None if text is None else {"type": "text", "text": text}
    if kind == "part":
        part_id, version = value.get("partId"), value.get("version")
        if not isinstance(part_id, str):
            return None
        if version is not None and (isinstance(version, bool) or not isinstance(version, int)):
            return None
        return {"type": "part", "partId": part_id, "version": version}
    if kind == "newpart":
        name, text = _text_field(value, "name"), _text_field(value, "text")
        return None if name is None or text is None else {"type": "newpart", "name": name, "text": text}
    return None


def blocks_of(value) -> Optional[list]:
    """The blocks of a JSON value (a list, or JSON text of one), or None when it isn't a list of blocks."""
    if isinstance(value, str):
        value = common.json_or_none(value)
    if not isinstance(value, list):
        return None
    blocks = [block_of(b) for b in value]
    return None if any(b is None for b in blocks) else blocks


def frozen_of(value) -> dict:
    """The well-formed entries of a frozen-parts map (a dict, or JSON text of one)."""
    if isinstance(value, str):
        value = common.json_or_none(value)
    out = {}
    for part_id, entry in (value.items() if isinstance(value, dict) else []):
        if isinstance(entry, dict):
            version = entry.get("version")
            out[part_id] = {"name": entry.get("name") if isinstance(entry.get("name"), str) else "",
                            "version": version if isinstance(version, int) and not isinstance(version, bool) else 0,
                            "text": entry.get("text") if isinstance(entry.get("text"), str) else ""}
    return out


def trim_segment(segment: str) -> str:
    """Without spaces, tabs, CR and LF at either end; other whitespace (a non-breaking space) stays."""
    return segment.strip(_TRIM)


def render(blocks: list, frozen: Optional[dict] = None, part_text=lambda block: None) -> str:
    """Exactly one text block renders as it is. Otherwise each block gives a
    segment (a part block the text `part_text` finds for it, else its frozen
    text), trimmed; empty segments are dropped, the rest joined by a blank line."""
    if len(blocks) == 1 and blocks[0]["type"] == "text":
        return blocks[0]["text"]
    frozen = frozen or {}
    segments = []
    for block in blocks:
        if block["type"] == "part":
            found = part_text(block)
            segment = found if found is not None else (frozen.get(block["partId"]) or {}).get("text")
        else:
            segment = block.get("text")
        if segment is None:
            continue
        trimmed = trim_segment(segment)
        if trimmed:
            segments.append(trimmed)
    return SEPARATOR.join(segments)


def part_as_text(blocks: list, part_id: str, text: str) -> list:
    """`blocks` with `part_id`'s box turned into `text`, each run of text blocks
    side by side joined into one as `render` joins segments: it reads the same."""
    joined, run = [], []

    def flush():
        if len(run) == 1:
            joined.append({"type": "text", "text": run[0]})
        elif len(run) > 1:
            joined.append({"type": "text", "text": SEPARATOR.join(s for s in (trim_segment(t) for t in run) if s)})
        run.clear()

    for block in blocks:
        if block["type"] == "text":
            run.append(block["text"])
        elif block["type"] == "part" and block["partId"] == part_id:
            run.append(text)
        else:
            flush()
            joined.append(block)
    flush()
    return joined


# --- snapshots (InstructionSnapshot) -----------------------------------------

def content_of(snapshot: dict) -> list:
    """The blocks, one text block holding `instruction` when the snapshot has none."""
    blocks = snapshot.get("blocks")
    return blocks if blocks is not None else [{"type": "text", "text": snapshot.get("instruction") or ""}]


def has_parts(snapshot: dict) -> bool:
    return any(b["type"] == "part" for b in content_of(snapshot))


def snapshot_from(value) -> dict:
    """An instruction snapshot from JSON, or VERSION_DRAFT_INVALID."""
    def bad():
        return Refused(400, "VERSION_DRAFT_INVALID", problem="it is not an instruction")

    if not isinstance(value, dict):
        raise bad()
    name = _text_field(value, "name")
    instruction = _text_field(value, "instruction")
    if name is None or instruction is None:
        raise bad()
    out = {"name": name, "instruction": instruction}
    if value.get("blocks") is not None:
        blocks = blocks_of(value["blocks"])
        if blocks is None:
            raise bad()
        out["blocks"] = blocks
    out["frozen"] = frozen_of(value.get("frozen"))
    return out


def snapshot_of(row: dict) -> dict:
    """An Instructions row as a version keeps it (InstructionSnapshot.of)."""
    text = row.get("instructions") or ""
    return {"name": row.get("name") or "", "instruction": text,
            "blocks": blocks_of(row.get("blocks")) or [{"type": "text", "text": text}],
            "frozen": frozen_of(row.get("frozen"))}


def comparable(snapshot: dict) -> dict:
    """What a commit compares: the name and the blocks."""
    return {"name": snapshot.get("name") or "", "blocks": content_of(snapshot)}


def fallback_name(text: str) -> str:
    """The instruction's first line without markdown markers, when nothing else names it."""
    for line in text.split("\n"):
        cleaned = line.strip().lstrip("#*-> ").rstrip("*")
        if cleaned.strip():
            return cleaned[:FALLBACK_NAME_CHARS - 1].rstrip() + "…" if len(cleaned) > FALLBACK_NAME_CHARS else cleaned
    return "Untitled instruction"


# --- rows -------------------------------------------------------------------

def row_key(instruction_id: str, version: int) -> str:
    return f"{instruction_id}#{int(version):010d}"


def rows_of(storage, account_id: str, instruction_id: str) -> list[dict]:
    """Every version row of the instruction in the partition, oldest first."""
    return storage.query(account_id, TABLE, prefix=f"{instruction_id}#") if instruction_id else []


def latest_row(storage, account_id: str, instruction_id: str) -> Optional[dict]:
    if not instruction_id:
        return None
    found = storage.query(account_id, TABLE, prefix=f"{instruction_id}#", newest_first=True, limit=1)
    return found[0] if found else None


def version_row(storage, account_id: str, instruction_id: str, version: int) -> Optional[dict]:
    return storage.get_item(account_id, TABLE, {"instructionKey": row_key(instruction_id, version)})


def role_of(row: dict, account_id: str) -> str:
    """The partition's role on the instruction: its creator's is OWNER, else the role kept on the row."""
    if row.get("creator") == account_id:
        return OWNER
    return row.get("role") if row.get("role") in (EDIT, VIEW) else VIEW


def latest_for(storage, account_id: str, instruction_id: str) -> Optional[tuple[dict, str, str]]:
    """The latest row as the partition sees it: (row, role, the partition holding it),
    its own first, else a bundled System one (read only)."""
    row = latest_row(storage, account_id, instruction_id)
    if row is not None:
        return row, role_of(row, account_id), account_id
    if account_id != SYSTEM:
        from items import templates

        row = latest_row(storage, SYSTEM, instruction_id) or templates.bundled(instruction_id)
        if row is not None:
            return row, VIEW, SYSTEM
    return None


def latest_rows(storage, account_id: str) -> list[dict]:
    """The latest row of each instruction in the partition."""
    latest = {}
    for row in storage.query(account_id, TABLE):
        latest[row["instructionId"]] = row
    return list(latest.values())


def _write_row(storage, account_id: str, row: dict) -> dict:
    stamp = common.now_iso()
    item = {k: v for k, v in row.items() if v is not None}
    item.setdefault("createdAt", stamp)
    item["updatedAt"] = stamp
    item["instructionKey"] = row_key(item["instructionId"], item["version"])
    storage.put_item(account_id, TABLE, item)
    return item


def _row(instruction_id: str, creator: str, name: str, text: str, version: int, composed: dict,
         current: Optional[dict] = None) -> dict:
    blocks = composed["blocks"]
    row = {"instructionId": instruction_id, "creator": creator, "name": name, "instructions": text, "version": version}
    for key in ("icon", "color", "category", "tags", "role"):
        if current and current.get(key):
            row[key] = current[key]
    if not (len(blocks) == 1 and blocks[0]["type"] == "text"):
        row["blocks"] = json.dumps(blocks, separators=(",", ":"))
    if composed["frozen"]:
        row["frozen"] = json.dumps(composed["frozen"], separators=(",", ":"))
    return row


# --- composing (InstructionComposer) ------------------------------------------

def compose(storage, account_id: str, instruction_id: str, blocks: list, base: Optional[dict], *,
            system: bool = False) -> dict:
    """`blocks` as the partition publishes them over `base`, the published
    snapshot (None for a new instruction): a part appears once; a part block
    added or changed names a part the partition holds, at a version it has; one
    unchanged since `base` that is gone keeps the text it rendered with; a new
    part box needs a name and text and becomes a part. With `system` (a
    re-render) each part renders the version it names, its latest when it
    follows; one that is gone keeps the text it had. Returns {blocks, frozen,
    text, created}: `created` the new parts, written by the publish."""
    from items import parts

    before = {b["partId"]: b for b in (content_of(base) if base else []) if b["type"] == "part"}
    placed, published, frozen, created = set(), [], {}, []
    for block in blocks:
        if block["type"] == "text":
            published.append(block)
            continue
        if block["type"] == "newpart":
            if not block["name"].strip() or not block["text"].strip():
                raise Refused(400, "INSTRUCTION_NEW_PART_EMPTY")
            name, text = parts.validated(block["name"], block["text"])
            part_id = parts.new_id()
            placed.add(part_id)
            created.append({"partId": part_id, "name": name, "text": text})
            published.append({"type": "part", "partId": part_id, "version": None})
            frozen[part_id] = {"name": name, "version": 1, "text": text}
            continue
        part_id = block["partId"]
        if part_id in placed:
            raise Refused(400, "INSTRUCTION_PART_DUPLICATE")
        placed.add(part_id)
        previous = ((base or {}).get("frozen") or {}).get(part_id)
        if system:
            frozen[part_id] = _system_rendered(storage, account_id, block, previous)
        else:
            frozen[part_id] = _rendered(storage, account_id, block, before.get(part_id) == block, previous)
        published.append(block)
    return {"blocks": published, "frozen": frozen, "text": render(published, frozen), "created": created}


def _frozen_part(row: dict) -> dict:
    return {"name": row.get("name") or "", "version": int(row.get("version") or 0), "text": row.get("text") or ""}


def _rendered(storage, account_id, block, unchanged: bool, previous: Optional[dict]) -> dict:
    from items import parts

    name = (previous or {}).get("name") or block["partId"]
    latest = parts.latest_seen(storage, account_id, block["partId"])
    if latest is None:
        if unchanged and previous is not None:
            return previous
        raise Refused(400, "PART_NOT_FOUND", name=name, partId=block["partId"])
    if block["version"] is None:
        return _frozen_part(latest)
    row = parts.version_seen(storage, account_id, block["partId"], block["version"])
    if row is None:
        raise Refused(400, "PART_VERSION_NOT_FOUND", name=latest.get("name") or "", version=block["version"],
                      partId=block["partId"])
    return _frozen_part(row)


def _system_rendered(storage, account_id, block, previous: Optional[dict]) -> dict:
    from items import parts

    latest = parts.latest_seen(storage, account_id, block["partId"])
    row = None
    if latest is not None:
        row = latest if block["version"] is None else parts.version_seen(storage, account_id, block["partId"],
                                                                         block["version"])
    if row is not None:
        return _frozen_part(row)
    if previous is not None:
        return previous
    raise Refused(400, "PART_NOT_FOUND", name=block["partId"], partId=block["partId"])


def describe(storage, account_id: str, blocks: list, frozen: dict) -> list[dict]:
    """One part box per part block, as the partition sees that part."""
    from items import parts

    out = []
    for block in blocks:
        if block["type"] != "part":
            continue
        shown = frozen.get(block["partId"])
        latest = parts.latest_seen(storage, account_id, block["partId"])
        if latest is None:
            out.append({"partId": block["partId"], "name": (shown or {}).get("name") or "", "creatorName": None,
                        "visibility": None, "role": None, "version": block["version"],
                        "renderedVersion": (shown or {}).get("version"), "latestVersion": None,
                        "unavailable": True, "text": (shown or {}).get("text") or ""})
            continue
        out.append({"partId": block["partId"], "name": latest.get("name") or "",
                    "creatorName": latest.get("creatorName"),
                    "visibility": parts.visibility_of(latest, account_id), "role": parts.role_of(latest, account_id),
                    "version": block["version"], "renderedVersion": (shown or {}).get("version"),
                    "latestVersion": int(latest.get("version") or 0), "unavailable": False,
                    "text": (shown or {}).get("text") or ""})
    return out


# --- the followers index (PartFollowerRepository.changes) ---------------------

def follower_changes(storage, account_id: str, instruction_id: str, before: list, after: list) -> None:
    """The index says what the instruction's new blocks place: each placement
    kept with when it was first made, each one gone removed."""
    from items import parts

    stamp = common.now_iso()
    kept = set()
    for block in after:
        if block["type"] != "part":
            continue
        kept.add(block["partId"])
        parts.place(storage, account_id, block["partId"], instruction_id, block["version"], stamp)
    for block in before:
        if block["type"] == "part" and block["partId"] not in kept:
            parts.unplace(storage, account_id, block["partId"], instruction_id)


# --- the versioning adapter (InstructionVersionAdapter) -----------------------

EMPTY = {"name": "", "instruction": "", "frozen": {}}


def unpublished_draft(storage, account_id: str, instruction_id: str) -> Optional[dict]:
    """The partition's draft of the instruction when that is all there is of it: a new one before its v1."""
    if latest_row(storage, account_id, instruction_id) is not None:
        return None
    draft = versions.get_draft(storage, account_id, TYPE, instruction_id)
    return draft if draft is not None and int(draft.get("baseVersion") or 0) == 0 else None


class InstructionsAdapter:
    type = TYPE

    def published(self, storage, account_id, item_id):
        found = latest_for(storage, account_id, item_id)
        if found is None:
            if unpublished_draft(storage, account_id, item_id) is None:
                return None
            return versions.Published(owner_id=account_id, version=0, snapshot=dict(EMPTY), editable=True)
        row, role, holder = found
        return versions.Published(owner_id=row.get("creator") or holder, version=int(row.get("version") or 1),
                                  snapshot=snapshot_of(row), editable=role != VIEW and holder == account_id,
                                  created_at=row.get("createdAt"))

    def published_for_system(self, storage, account_id, item_id):
        row = latest_row(storage, account_id, item_id)
        if row is None:
            return None
        return versions.Published(owner_id=row.get("creator") or account_id, version=int(row.get("version") or 1),
                                  snapshot=snapshot_of(row), editable=True, created_at=row.get("createdAt"))

    def normalize(self, snapshot):
        draft = snapshot_from(snapshot)
        if len(draft["name"]) > MAX_NAME_CHARS:
            raise Refused(400, "VERSION_DRAFT_INVALID", problem="the name is too long")
        return draft

    def publish(self, storage, account_id, item_id, published, snapshot, version, *, author_id):
        return _publication(storage, account_id, item_id, published, snapshot, version, author_id, rerender=False)

    def republish(self, storage, account_id, item_id, published, snapshot, version, *, author_id):
        return _publication(storage, account_id, item_id, published, snapshot, version, author_id, rerender=True)

    def render(self, storage, account_id, snapshot):
        shown = snapshot_from(snapshot)
        return f"{shown['name']}\n\n{shown['instruction']}"

    def comparable(self, snapshot):
        return comparable(snapshot_from(snapshot))

    def restorable(self, snapshot):
        shown = snapshot_from(snapshot)
        return {**shown, "blocks": content_of(shown)}

    def legacy_versions(self, storage, account_id, item_id, published):
        return [{"version": int(r.get("version") or 1), "ownerId": r.get("creator") or account_id,
                 "authorId": r.get("creator") or account_id, "createdAt": r.get("createdAt"),
                 "snapshot": snapshot_of(r)} for r in rows_of(storage, account_id, item_id)]


def _publication(storage, account_id, item_id, published, snapshot, version, author_id, *, rerender) -> dict:
    """Writes `snapshot` as `version`: the next Instructions row, the parts its new
    part boxes make and the followers index. Returns the snapshot as stored."""
    from items import parts

    draft = snapshot_from(snapshot)
    current = None
    if published is not None and published.version > 0:
        current = version_row(storage, account_id, item_id, published.version)
        if current is None:
            raise Refused(400, "VERSION_ITEM_NOT_FOUND")
    base = snapshot_of(current) if current else None
    if draft.get("blocks") is None and base is not None and has_parts(base):
        raise Refused(409, "INSTRUCTION_HAS_PARTS")
    composed = compose(storage, account_id, item_id, content_of(draft), base, system=rerender)
    if not composed["text"].strip():
        raise Refused(400, "INSTRUCTION_TEXT_BLANK")
    name = draft["name"].strip() or ((current or {}).get("name") or "").strip() or fallback_name(composed["text"])
    creator = (current or {}).get("creator") or author_id
    row = _row(item_id, creator, name, composed["text"], version, composed, current)
    stored = snapshot_of(row)
    if len(json.dumps(stored)) > versions.MAX_SNAPSHOT_CHARS:
        raise Refused(400, "VERSION_DRAFT_INVALID", problem="it is too large")
    for part in composed["created"]:
        parts.write_first(storage, account_id, part["partId"], author_id, part["name"], part["text"],
                          from_instruction=item_id)
    _write_row(storage, account_id, row)
    follower_changes(storage, account_id, item_id, content_of(base) if base else [], composed["blocks"])
    common.forget_tombstone(storage, account_id, TABLE, item_id)
    return stored


ADAPTER = InstructionsAdapter()
versions.register(ADAPTER)


# --- responses ----------------------------------------------------------------

def response_of(storage, account_id: str, row: dict, role: str, **extras) -> dict:
    """InstructionResponse of one row, its part boxes as the partition sees them."""
    snapshot = snapshot_of(row)
    blocks = content_of(snapshot)
    tags = row.get("tags")
    return {"id": row["instructionId"], "version": int(row.get("version") or 1), "name": row.get("name") or "",
            "instruction": row.get("instructions") or "", "icon": row.get("icon"), "color": row.get("color"),
            "tags": tags if isinstance(tags, list) else None, "category": row.get("category"), "role": role,
            "createdAt": row.get("createdAt"), "blocks": blocks,
            "parts": describe(storage, account_id, blocks, snapshot["frozen"]),
            "draft": None, "usageCount": None, "lastUsedAt": None, **extras}


def _unpublished_response(storage, account_id: str, instruction_id: str, draft: dict) -> Optional[dict]:
    try:
        snapshot = snapshot_from(common.json_or_none(draft.get("snapshot")))
    except Refused:
        return None
    content = content_of(snapshot)
    return {"id": instruction_id, "version": 0, "name": snapshot["name"], "instruction": render(content),
            "icon": None, "color": None, "tags": None, "category": None, "role": OWNER, "createdAt": None,
            "blocks": content, "parts": describe(storage, account_id, content, {}),
            "draft": {"baseVersion": int(draft.get("baseVersion") or 0), "updatedAt": draft.get("updatedAt") or ""},
            "usageCount": None, "lastUsedAt": None}


def new_id() -> str:
    # A bare UUIDv4: the Mac's id until sync maps it (design rule 33); the server's own ids carry ID_PREFIX.
    return str(uuid.uuid4())


# --- the API ------------------------------------------------------------------

def create(storage, account_id: str, body) -> dict:
    """POST /instruction {instruction?, instructionName?, existingInstructionId?, blocks?}:
    an instruction the partition may edit gets its next version (the same content
    commits nothing); otherwise a new one, a copy of one it may only read."""
    if not isinstance(body, dict):
        raise Refused(400, "INVALID_REQUEST_FORMAT")
    text = body.get("instruction")
    name = body.get("instructionName")
    existing = body.get("existingInstructionId")
    if (text is not None and not isinstance(text, str)) or (name is not None and not isinstance(name, str)) \
            or (existing is not None and not isinstance(existing, str)):
        raise Refused(400, "INVALID_REQUEST_FORMAT")
    blocks = None
    if body.get("blocks") is not None:
        blocks = blocks_of(body["blocks"])
        if blocks is None:
            raise Refused(400, "INVALID_REQUEST_FORMAT")
    text = text or ""
    existing = existing or None
    found = latest_for(storage, account_id, existing) if existing else None
    if found is not None and found[1] != VIEW and found[2] == account_id:
        snapshot = {"name": name or "", "instruction": text, **({"blocks": blocks} if blocks is not None else {})}
        done = versions.commit(storage, account_id, TYPE, existing, snapshot, author_id=account_id,
                               reason=versions.COMMITTED)
        row = version_row(storage, account_id, existing, done["version"])
        return response_of(storage, account_id, row, role_of(row, account_id))
    copied = found[0] if found is not None else None
    instruction_id = existing if existing and found is None else new_id()
    if blocks is not None:
        composed = compose(storage, account_id, instruction_id, blocks, None)
        if not composed["text"].strip():
            raise Refused(400, "INSTRUCTION_TEXT_BLANK")
    else:
        composed = {"blocks": [{"type": "text", "text": text}], "frozen": {}, "text": text, "created": []}
    from items import parts

    clean = (name or "").strip() or fallback_name(composed["text"])
    row = _row(instruction_id, account_id, clean, composed["text"], 1, composed)
    for part in composed["created"]:
        parts.write_first(storage, account_id, part["partId"], account_id, part["name"], part["text"],
                          from_instruction=instruction_id)
    with versions._LOCK:
        written = _write_row(storage, account_id, row)
        follower_changes(storage, account_id, instruction_id, [], composed["blocks"])
        versions.put_version(storage, account_id, TYPE, instruction_id, version=1, owner_id=account_id,
                             author_id=account_id, reason="FORKED" if copied else versions.CREATED,
                             snapshot=snapshot_of(written),
                             details={"forkedFrom": copied["instructionId"],
                                      "forkedFromVersion": str(copied.get("version") or 1)} if copied else None)
        common.forget_tombstone(storage, account_id, TABLE, instruction_id)
    return response_of(storage, account_id, written, OWNER)


def start_draft(storage, account_id: str, body) -> dict:
    """POST /instruction/draft {name?, blocks?}: a new instruction, its author's draft alone (version 0)."""
    body = body if isinstance(body, dict) else {}
    name = body.get("name")
    snapshot = {"name": name if name is not None else "", "instruction": ""}
    if body.get("blocks") is not None:
        snapshot["blocks"] = body["blocks"]
    instruction_id = new_id()
    versions.start_draft(storage, account_id, TYPE, instruction_id, snapshot)
    return {"id": instruction_id}


def get_version(storage, account_id: str, instruction_id: Optional[str], version) -> dict:
    """GET /instruction/version?instructionId=&version=: that version with its part boxes."""
    try:
        number = int(str(version).strip()) if version is not None else None
    except ValueError:
        number = None
    if not instruction_id or number is None:
        raise Refused(400, "INSTRUCTION_ID_OR_VERSION_INVALID")
    found = latest_for(storage, account_id, instruction_id)
    row = None
    if found is not None:
        row = found[0] if int(found[0].get("version") or 1) == number else \
            version_row(storage, found[2], instruction_id, number)
    if row is None:
        raise Refused(404, "INSTRUCTION_VERSION_NOT_FOUND")
    return response_of(storage, account_id, row, found[1])


def delete(storage, account_id: str, instruction_id: Optional[str]) -> dict:
    """DELETE /instruction/{instructionId}: its creator's alone; one that isn't here is already gone."""
    if not instruction_id:
        raise common.missing("instructionId")
    from items import parts

    row = latest_row(storage, account_id, instruction_id)
    if row is None:
        if latest_row(storage, SYSTEM, instruction_id) is not None:
            raise Refused(403, "INSTRUCTION_DELETE_FORBIDDEN")
        versions.delete_all(storage, account_id, TYPE, instruction_id)
        return common.STATUS_SUCCESS
    if role_of(row, account_id) != OWNER:
        raise Refused(403, "INSTRUCTION_DELETE_FORBIDDEN")
    with versions._LOCK:
        kept = {"row": row, "followers": [f for f in storage.query(account_id, parts.FOLLOWERS)
                                          if f.get("instructionId") == instruction_id]}
        for r in rows_of(storage, account_id, instruction_id):
            storage.delete_item(account_id, TABLE, {"instructionKey": r["instructionKey"]})
        versions.delete_all(storage, account_id, TYPE, instruction_id)
        parts.forget_instruction(storage, account_id, instruction_id)
        common.tombstone(storage, account_id, TABLE, instruction_id, kept=kept)
    return common.STATUS_SUCCESS


def _newest_first(rows: list[dict]) -> list[dict]:
    return sorted(sorted(rows, key=lambda r: r["instructionId"]), key=lambda r: r.get("createdAt") or "", reverse=True)


def listing(storage, account_id: str, *, every_version: bool = False) -> dict:
    """GET /instructions: the latest of each, newest first, with the partition's use
    of it and its draft; new ones only a draft holds first, as version 0.
    `all=true`: every version, sorted by id and version descending."""
    if every_version:
        rows = sorted(storage.query(account_id, TABLE), key=lambda r: (r["instructionId"], -int(r.get("version") or 1)))
        latest = {r["instructionId"]: int(r.get("version") or 1) for r in latest_rows(storage, account_id)}
        return {"instructions": [
            {**response_of(storage, account_id, r, role_of(r, account_id)),
             **({} if int(r.get("version") or 1) == latest[r["instructionId"]] else {"parts": []})} for r in rows]}
    totals = usage_totals(storage, account_id)
    drafts = versions.draft_ids(storage, account_id, TYPE)
    rows = _newest_first(latest_rows(storage, account_id))
    listed = {r["instructionId"] for r in rows}
    unpublished = [(d.get("updatedAt") or "", _unpublished_response(storage, account_id, i, d))
                   for i, d in drafts.items() if int(d.get("baseVersion") or 0) == 0 and i not in listed]
    out = [resp for _, resp in sorted(unpublished, key=lambda p: p[0], reverse=True) if resp]
    for row in rows:
        used = totals.get(row["instructionId"]) or {}
        draft = drafts.get(row["instructionId"])
        out.append(response_of(storage, account_id, row, role_of(row, account_id),
                               usageCount=used.get("count", 0), lastUsedAt=used.get("lastUsedAt"),
                               draft={"baseVersion": int(draft.get("baseVersion") or 0),
                                      "updatedAt": draft.get("updatedAt") or ""} if draft else None))
    return {"instructions": out}


def recent(storage, account_id: str, limit=None) -> dict:
    """GET /instructions/recent?limit=: the latest of the most recently used, by recency."""
    size = common.page_size(limit, RECENT_DEFAULT, RECENT_MAX)
    totals = usage_totals(storage, account_id)
    ordered = sorted(totals.items(), key=lambda p: p[1].get("lastUsedAt") or "", reverse=True)
    out = []
    for instruction_id, _ in ordered:
        found = latest_for(storage, account_id, instruction_id)
        if found is not None:
            out.append(response_of(storage, account_id, found[0], found[1]))
        if len(out) == size:
            break
    return {"instructions": out}


# --- usage (InstructionUsageService) ------------------------------------------

def record_use(storage, account_id: str, conversation_id: str, instruction_id: str) -> bool:
    """Counts the instruction once per conversation (trackInstructionUsage); True when it was new."""
    if not conversation_id or not instruction_id:
        return False
    key = {"convInstKey": f"{conversation_id}#{instruction_id}"}
    if storage.get_item(account_id, USAGE_SEEN, key) is not None:
        return False
    stamp = common.now_iso()
    storage.put_item(account_id, USAGE_SEEN, {**key, "seenAt": stamp})
    current = storage.get_item(account_id, USAGE, {"instructionId": instruction_id}) or {}
    storage.put_item(account_id, USAGE, {"instructionId": instruction_id,
                                         "usageCount": int(current.get("usageCount") or 0) + 1, "lastUsedAt": stamp})
    return True


def _uses(storage, account_id: str) -> dict[str, dict[str, Optional[str]]]:
    """Every (instruction, conversation) use: recorded rows and the Message rows, earliest time each."""
    uses: dict[str, dict[str, Optional[str]]] = {}

    def add(instruction_id, conversation_id, at):
        if not instruction_id or not conversation_id:
            return
        seen = uses.setdefault(instruction_id, {})
        if conversation_id not in seen or (at and (seen[conversation_id] is None or at < seen[conversation_id])):
            seen[conversation_id] = at or seen.get(conversation_id)

    for row in storage.query(account_id, USAGE_SEEN):
        conversation_id, _, instruction_id = (row.get("convInstKey") or "").partition("#")
        add(instruction_id, conversation_id, row.get("seenAt"))
    for row in storage.query(account_id, "Message"):
        if row.get("role") in (None, "user") and isinstance(row.get("instructionId"), str):
            add(row["instructionId"].strip(), row.get("conversationId"), row.get("createdAt"))
    return uses


def usage_totals(storage, account_id: str) -> dict[str, dict]:
    """By instruction id: {count, lastUsedAt} of the partition's own use."""
    counted = {r["instructionId"]: r for r in storage.query(account_id, USAGE)}
    out = {}
    for instruction_id, convs in _uses(storage, account_id).items():
        stamps = [t for t in convs.values() if t]
        recorded = counted.get(instruction_id) or {}
        last = max([t for t in [recorded.get("lastUsedAt"), *stamps] if t], default=None)
        out[instruction_id] = {"count": max(int(recorded.get("usageCount") or 0), len(convs)), "lastUsedAt": last}
    for instruction_id, recorded in counted.items():
        out.setdefault(instruction_id, {"count": int(recorded.get("usageCount") or 0),
                                        "lastUsedAt": recorded.get("lastUsedAt")})
    return out


def usage(storage, account_id: str, instruction_id: Optional[str]) -> dict:
    """GET /instruction/{instructionId}/usage: in how many conversations the partition
    used it, when last, and which still exist, newest first (ones without a time last)."""
    from items import conversations

    if not instruction_id or latest_for(storage, account_id, instruction_id) is None:
        raise Refused(404, "INSTRUCTION_NOT_FOUND")
    convs = _uses(storage, account_id).get(instruction_id, {})
    ordered = sorted(convs.items(), key=lambda p: (p[1] is not None, p[1] or ""), reverse=True)
    shown = ordered[:MAX_USAGE_CONVERSATIONS]
    listed = []
    for conversation_id, at in shown:
        row = conversations.get(storage, account_id, conversation_id)
        if row is not None:
            listed.append({"conversationId": conversation_id, "title": row.get("title"), "firstUsedAt": at})
    total = usage_totals(storage, account_id).get(instruction_id) or {}
    return {"usageCount": max(int(total.get("count") or 0), len(listed)), "lastUsedAt": total.get("lastUsedAt"),
            "conversations": listed, "omitted": len(ordered) - len(shown)}


# --- the import of the Mac app's Build store ------------------------------------

def import_build_store(src, storage) -> int:
    """build_instructions (+ _versions, _drafts) and build_instruction_usage into
    Instructions rows (one per kept version), EntityVersions rows and drafts, and
    InstructionUsageSeen/InstructionUsage rows. Ids and partitions are kept; a
    deleted one becomes a tombstone; a row the engine has is never overwritten."""
    from items import build_rows as build_import

    count = 0
    kept_versions: dict[tuple, list] = {}
    for v in build_import._rows(src, "build_instruction_versions", "account_id, instruction_id, version"):
        kept_versions.setdefault((v["account_id"], v["instruction_id"]), []).append(v)
    for row in build_import._rows(src, "build_instructions"):
        account, instruction_id = row["account_id"], row["id"]
        if row["deleted_at"]:
            build_import._tombstone_new(storage, account, TABLE, instruction_id, row["deleted_at"])
            continue
        latest = build_import._json(row["snapshot_json"], {}) or {}
        role = row["role"] if row["role"] in (EDIT, VIEW) else OWNER
        creator = account if role == OWNER else (latest.get("creatorId") or latest.get("creator") or "")
        persona = {k: latest.get(k) for k in ("icon", "color", "category", "tags") if latest.get(k)}
        records = {int(v["version"]): v for v in kept_versions.get((account, instruction_id), [])}
        version = int(row["version"] or 0)
        for number, v in sorted(records.items()):
            record = build_import._json(v["record_json"], {}) or {}
            try:
                snap = snapshot_from(record.get("snapshot"))
            except Refused:
                continue
            extra = {**(persona if number == version else {}), **({"role": role} if role != OWNER else {})}
            item = _row(instruction_id, creator, snap["name"] or row["name"], snap["instruction"], number,
                        {"blocks": content_of(snap), "frozen": snap["frozen"]}, extra)
            item.update({"createdAt": v["created_at"], "updatedAt": v["created_at"],
                         "instructionKey": row_key(instruction_id, number)})
            count += build_import.put_new(storage, account, TABLE, {"instructionKey": item["instructionKey"]}, item)
            vkey = versions.version_key(TYPE, instruction_id, number)
            if storage.get_item(account, versions.TABLE, {"versionKey": vkey}) is None:
                versions.put_version(storage, account, TYPE, instruction_id, version=number, owner_id=creator or account,
                                     author_id=record.get("authorId") or creator or account,
                                     reason=record.get("reason") or versions.BASELINE, snapshot=snapshot_of(item),
                                     created_at=v["created_at"], message=record.get("message"),
                                     details=record.get("details") if isinstance(record.get("details"), dict) else None,
                                     author_name=record.get("authorName"))
        if version >= 1 and version not in records:
            text = latest.get("instruction") if isinstance(latest.get("instruction"), str) else ""
            blocks = blocks_of(latest.get("blocks")) or [{"type": "text", "text": text}]
            item = _row(instruction_id, creator, row["name"] or latest.get("name") or "", text, version,
                        {"blocks": blocks, "frozen": frozen_of(latest.get("frozen"))},
                        {**persona, **({"role": role} if role != OWNER else {})})
            stamp = latest.get("createdAt") or row["updated_at"]
            item.update({"createdAt": stamp, "updatedAt": row["updated_at"],
                         "instructionKey": row_key(instruction_id, version)})
            count += build_import.put_new(storage, account, TABLE, {"instructionKey": item["instructionKey"]}, item)
    for d in build_import._rows(src, "build_instruction_drafts"):
        draft = build_import._json(d["draft_json"], {}) or {}
        key = {"versionKey": versions.draft_key(TYPE, d["instruction_id"])}
        if not isinstance(draft.get("rev"), int) or not isinstance(draft.get("baseVersion"), int) \
                or storage.get_item(d["account_id"], versions.TABLE, key) is not None:
            continue
        try:
            snapshot = ADAPTER.normalize(draft.get("snapshot"))
        except Refused:
            continue
        storage.put_item(d["account_id"], versions.TABLE, {
            **key, "entityKey": versions.entity_key(TYPE, d["instruction_id"]), "type": TYPE,
            "entityId": d["instruction_id"], "authorId": d["account_id"], "baseVersion": draft["baseVersion"],
            "rev": draft["rev"], "updatedAt": d["updated_at"], "snapshot": json.dumps(snapshot, separators=(",", ":")),
            **({"restoredFrom": draft["restoredFrom"]} if isinstance(draft.get("restoredFrom"), int) else {})})
    for u in build_import._rows(src, "build_instruction_usage"):
        key = {"convInstKey": f"{u['conversation_id']}#{u['instruction_id']}"}
        if build_import.put_new(storage, u["account_id"], USAGE_SEEN, key, {**key, "seenAt": u["first_used_at"]}):
            current = storage.get_item(u["account_id"], USAGE, {"instructionId": u["instruction_id"]}) or {}
            last = max(filter(None, [current.get("lastUsedAt"), u["first_used_at"]]))
            storage.put_item(u["account_id"], USAGE, {"instructionId": u["instruction_id"],
                                                      "usageCount": int(current.get("usageCount") or 0) + 1,
                                                      "lastUsedAt": last})
    return count
