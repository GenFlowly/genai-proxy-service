"""Parts, instructions and agents in the sync (design rules 33 to 37), the kinds
whose ids the server maps on their first push: each goes alone, in the order
part, instruction, agent, while any of it is pending, and the reply's id map
rewrites the local rows (the item, its versions and drafts, its followers, and
everything that names it) in one transaction, so a repeated push after a lost
reply is idempotent. An item that waits to go up keeps this Mac's id until the
server has taken it as it is here: the server knows it by that id, and an agent by
no other. A pull brings each kind's latest version with the account's role; a pulled
`clientId` maps onto the local row first, so nothing doubles.

An instruction that only renders a changed part again is no one's edit: the server
does the same once it has the part, and compares a pushed instruction with the last
edit there, not with such a version. So none is pushed, and an edit goes up at the
time of the edit, whatever a part's change has made of the instruction here since.
For the same reason an edit the server refused stays when all that happened there is
such a version: nobody has edited the instruction since, and the edit is only here.

Never pushed: a part or instruction this account may only read (role VIEW), one
that is a draft alone (no version yet), a deleted, account-origin or bundled
agent. A deleted part or instruction goes as a tombstone with the rest. One the server
won't delete is restored here from the copy the tombstone kept; one other commits
overtook there stays deleted, and goes again with every run.
"""
import json
import logging
from typing import Callable, Optional

from hosts.mac.sync.state import NO_EDIT, NO_PLACE, TOMBSTONES_TABLE

logger = logging.getLogger(__name__)

PART, INSTRUCTION, AGENT = "part", "instruction", "agent"
KINDS = (PART, INSTRUCTION, AGENT)
TABLE = {PART: "Parts", INSTRUCTION: "Instructions", AGENT: "CustomerGraphs"}
BODY = {PART: "parts", INSTRUCTION: "instructions", AGENT: "agents"}
# The reply's id map for each kind.
IDS = {PART: "partIds", INSTRUCTION: "instructionIds", AGENT: "agentIds"}
KEY_FIELD = {PART: "partKey", INSTRUCTION: "instructionKey", AGENT: "graphId"}
KIND_OF_TABLE = {table: kind for kind, table in TABLE.items()}
KIND_OF_BODY = {body: kind for kind, body in BODY.items()}
BUNDLED = "bundled:"
CLOUD = "cloud"
PULLED_ROLES = ("OWNER", "EDIT", "VIEW")


def _text(value) -> Optional[str]:
    return value if isinstance(value, str) and value else None


def write_whole(storage, fn):
    """`fn(conn)` in one write that commits, drafts and restores of the item layer stay out of: they take
    their lock and then the file, and so does this."""
    from items import versions

    with versions._LOCK:
        return storage.db.write(fn)


def _module(kind: str):
    from items import instructions, parts

    return parts if kind == PART else instructions


# --- push --------------------------------------------------------------------------

def _latest(storage, account: str, kind: str, item_id: str) -> Optional[dict]:
    if kind == AGENT:
        from items import agents

        return agents._live(storage.get_item(account, TABLE[AGENT], {"graphId": item_id}))
    return _module(kind).latest_row(storage, account, item_id)


def pushable(storage, account: str, kind: str, item_id: str) -> Optional[dict]:
    """The row to push for a pending item, or None when nothing of it may go (its mark is then stale)."""
    row = _latest(storage, account, kind, item_id)
    if row is None:
        return None
    if kind == AGENT:
        if row.get("syncOrigin") == CLOUD or item_id.startswith(BUNDLED):
            return None
        return row
    module = _module(kind)
    return None if module.role_of(row, account) == module.VIEW else row


def changed_here(storage, account: str, kind: str, item_id: str) -> bool:
    """Whether a marked row that isn't pushable holds something of the person's: their change to an
    agent of the account, which no push carries. A pull writes without a mark."""
    row = _latest(storage, account, kind, item_id) if kind == AGENT else None
    return row is not None and row.get("syncOrigin") == CLOUD


def wire_row(storage, account: str, kind: str, item_id: str, row: dict) -> Optional[dict]:
    """The row as the push carries it; None when it can't be made (an agent whose spec won't export)."""
    if kind == AGENT:
        from items import agent_spec
        from items.common import Refused

        try:
            spec = agent_spec.export_spec(storage, account, item_id)
        except Refused as refused:
            logger.info("sync agent not exported id=%s code=%s", item_id, refused.code)
            return None
        return {"id": item_id, "updatedAt": row.get("updatedAt"), "spec": spec}
    edited = _since_edit(storage, account, item_id)[-1] if kind == INSTRUCTION else row
    return {"id": item_id, "updatedAt": edited.get("updatedAt"), "name": row.get("name") or "",
            "snapshot": _module(kind).snapshot_of(row)}


def rendered_again(storage, account: str, item_id: str) -> bool:
    """Whether the instruction's latest version here has the name and the blocks of the one before."""
    from items import instructions

    versions = storage.query(account, TABLE[INSTRUCTION], prefix=f"{item_id}#", newest_first=True, limit=2)
    return len(versions) == 2 and _said(instructions, versions[0]) == _said(instructions, versions[1])


def _since_edit(storage, account: str, item_id: str) -> list[dict]:
    """The instruction's versions here from the latest down to the last edit: that one, and what changed parts made of it."""
    from items import instructions

    rows = storage.query(account, TABLE[INSTRUCTION], prefix=f"{item_id}#", newest_first=True)
    edit = next((i for i, (newer, older) in enumerate(zip(rows, rows[1:])) if _said(instructions, newer) != _said(instructions, older)), len(rows) - 1)
    return rows[:edit + 1]


def _said(instructions, row: dict) -> dict:
    return instructions.comparable(instructions.snapshot_of(row))


def _parts_in(blocks: list) -> set[str]:
    return {b["partId"] for b in blocks if b["type"] == "part"}


def _deleted_there(storage, account: str, item_id: str, name: str, snapshot: dict) -> Optional[set[str]]:
    """The parts whose deletion is all that was done to the instruction there since a version from below
    the edit here: a deleted part is text there. None when somebody edited it, or it says what the edit does."""
    from items import instructions

    there = {"name": name, "blocks": instructions.content_of(snapshot)}
    latest, *older = storage.query(account, TABLE[INSTRUCTION], prefix=f"{item_id}#", newest_first=True)
    if _said(instructions, latest) == there:
        return None
    for row in older:
        was = instructions.snapshot_of(row)
        blocks = instructions.content_of(was)
        gone = _parts_in(blocks) - _parts_in(there["blocks"])
        for part_id in gone:
            blocks = instructions.part_as_text(blocks, part_id, (was["frozen"].get(part_id) or {}).get("text") or "")
        if {"name": was["name"], "blocks": blocks} == there:
            return gone
    return None


def _parts_changed(storage, account: str, item_id: str, deleted: set[str]) -> None:
    """The edit here takes what became of its parts, as the server's copy did: the text of each new
    version, and a deleted one's for its box."""
    from items import instructions, parts

    for part_id in _parts_in(instructions.content_of(instructions.snapshot_of(_latest(storage, account, INSTRUCTION, item_id)))):
        if part_id in deleted:
            parts.freeze(storage, account, item_id, part_id, account)
        elif (part := parts.latest_row(storage, account, part_id)) is not None:
            parts.cascade(storage, account, part_id, int(part["version"]), account, only=item_id)


def mapped_batch(storage, state, account: str, requeued: set, add: Callable[[str, str, str, dict], bool], marks: dict) -> Optional[str]:
    """The first kind with rows pending, alone: `add(body, table, pk, row)` takes each row while it
    fits. `marks` are the ones read before the rows. Returns the kind, or None when no id-mapped kind
    has anything to push."""
    from hosts.mac.sync.rows import SERVER_ITEM_ID

    for kind in KINDS:
        table = TABLE[kind]
        stale, took = [], False
        for item_id in state.pending(account, table):
            if f"{table}:{item_id}" in requeued:
                continue
            row = pushable(storage, account, kind, item_id)
            no_edit = kind == INSTRUCTION and SERVER_ITEM_ID.match(item_id) and marks.get((table, item_id)) == NO_EDIT
            if no_edit or (row is None and not changed_here(storage, account, kind, item_id)):
                stale.append((table, item_id))
                continue
            sent = wire_row(storage, account, kind, item_id, row) if row is not None else None
            if sent is None:
                state.refuse(account, [(table, item_id)], NO_PLACE, marks)
                continue
            if not add(BODY[kind], table, item_id, sent):
                break
            took = True
        if stale:
            state.unmark(account, stale, marks)
        if took:
            return kind
    return None


# --- the id maps -------------------------------------------------------------------------

def _rename_prefixed(storage, account: str, table: str, key_field: str, old_prefix: str, new_prefix: str, fields: dict) -> None:
    """Rows of `table` whose key starts with `old_prefix` re-keyed under `new_prefix`, `fields` changed with them."""
    for row in storage.query(account, table, prefix=old_prefix):
        storage.delete_item(account, table, {key_field: row[key_field]})
        storage.put_item(account, table, {**row, key_field: new_prefix + row[key_field][len(old_prefix):], **fields})


def _rewrite_json(text, rename: Callable[[object], bool]):
    """A JSON column (text or value) with `rename` applied; None when it doesn't change."""
    value = json.loads(text) if isinstance(text, str) else text
    if value is None or not rename(value):
        return None
    return json.dumps(value, separators=(",", ":")) if isinstance(text, str) else value


def _rename_part_in_snapshot(snapshot, old: str, new: str) -> bool:
    """A part block naming `old`, and its frozen text, now name `new`."""
    if not isinstance(snapshot, dict):
        return False
    changed = False
    for block in snapshot.get("blocks") or []:
        if isinstance(block, dict) and block.get("type") == "part" and block.get("partId") == old:
            block["partId"] = new
            changed = True
    frozen = snapshot.get("frozen")
    if isinstance(frozen, dict) and old in frozen:
        frozen[new] = frozen.pop(old)
        changed = True
    return changed


def _rename_instruction_in_config(config, old: str, new: str) -> bool:
    if isinstance(config, dict) and config.get("instruction_id") == old:
        config["instruction_id"] = new
        return True
    return False


def _rewrite_versions(storage, account: str, type_: str, old: str, new: str) -> None:
    from items import versions

    _rename_prefixed(storage, account, versions.TABLE, "versionKey", f"{type_}#{old}#", f"{type_}#{new}#",
                     {"entityKey": versions.entity_key(type_, new), "entityId": new})


def _rewrite_references(storage, account: str, kind: str, old: str, new: str) -> None:
    """Everything else that names the item, by column or inside a JSON document."""
    from items import versions

    if kind == PART:
        from items import instructions, parts

        _rename_prefixed(storage, account, parts.FOLLOWERS, "followerKey", f"{old}#", f"{new}#", {"partId": new})
        for row in storage.query(account, instructions.TABLE):
            blocks = _rewrite_json(row.get("blocks"), lambda v: _rename_part_in_snapshot({"blocks": v}, old, new))
            frozen = _rewrite_json(row.get("frozen"), lambda v: _rename_part_in_snapshot({"frozen": v}, old, new))
            if blocks is not None or frozen is not None:
                storage.put_item(account, instructions.TABLE, {**row, **({"blocks": blocks} if blocks is not None else {}),
                                                              **({"frozen": frozen} if frozen is not None else {})})
        for row in storage.query(account, versions.TABLE, prefix=f"{instructions.TYPE}#"):
            snapshot = _rewrite_json(row.get("snapshot"), lambda v: _rename_part_in_snapshot(v, old, new))
            if snapshot is not None:
                storage.put_item(account, versions.TABLE, {**row, "snapshot": snapshot})
        return
    if kind == INSTRUCTION:
        from items import instructions, parts

        for row in storage.query(account, parts.FOLLOWERS):
            if row.get("instructionId") == old:
                storage.delete_item(account, parts.FOLLOWERS, {"followerKey": row["followerKey"]})
                storage.put_item(account, parts.FOLLOWERS, {**row, "followerKey": parts.follower_key(row["partId"], new),
                                                            "instructionId": new})
        for row in storage.query(account, "Message"):
            if row.get("instructionId") == old:
                storage.put_item(account, "Message", {**row, "instructionId": new})
        for row in storage.query(account, instructions.USAGE_SEEN):
            conversation_id, _, instruction_id = row["convInstKey"].partition("#")
            if instruction_id == old:
                storage.delete_item(account, instructions.USAGE_SEEN, {"convInstKey": row["convInstKey"]})
                storage.put_item(account, instructions.USAGE_SEEN, {**row, "convInstKey": f"{conversation_id}#{new}"})
        usage = storage.get_item(account, instructions.USAGE, {"instructionId": old})
        if usage is not None:
            storage.delete_item(account, instructions.USAGE, {"instructionId": old})
            storage.put_item(account, instructions.USAGE, {**usage, "instructionId": new})
        for row in storage.query(account, TABLE[AGENT]):
            changed = False
            nodes = []
            for node in row.get("nodes") or []:
                config = _rewrite_json(node.get("config"), lambda v: _rename_instruction_in_config(v, old, new)) if isinstance(node, dict) else None
                nodes.append({**node, "config": config} if config is not None else node)
                changed = changed or config is not None
            if changed:
                storage.put_item(account, TABLE[AGENT], {**row, "nodes": nodes})
        storage.db.conn().execute("UPDATE coding_jobs SET record = json_set(record, '$.instructionId', ?) WHERE account_id = ?"
                                  " AND json_extract(record, '$.instructionId') = ?", (new, account, old))
        return
    from items import agents, coding_preferences

    for row in storage.query(account, "Conversation"):
        if row.get("agentId") == old:
            storage.put_item(account, "Conversation", {**row, "agentId": new})
    storage.db.conn().execute("UPDATE coding_jobs SET record = json_set(record, '$.agentId', ?) WHERE account_id = ?"
                              " AND json_extract(record, '$.agentId') = ?", (new, account, old))
    _rename_prefixed(storage, account, agents.TEST_RUNS_TABLE, "runKey", f"{old}#", f"{new}#", {"graphId": new})
    usage = storage.get_item(account, agents.USAGE_TABLE, {"graphId": old})
    if usage is not None:
        storage.delete_item(account, agents.USAGE_TABLE, {"graphId": old})
        storage.put_item(account, agents.USAGE_TABLE, {**usage, "graphId": new})
    preference = storage.get_item(account, coding_preferences.TABLE, {"scope": f"agent#{old}"})
    if preference is not None:
        storage.delete_item(account, coding_preferences.TABLE, {"scope": f"agent#{old}"})
        storage.put_item(account, coding_preferences.TABLE, {**preference, "scope": f"agent#{new}"})


def rewrite_ids(storage, state, account: str, kind: str, id_map: dict) -> None:
    """The server named these items by other ids: the item's rows, its versions and drafts, and
    everything that names it take the server's id. An item the server id already names here (pulled
    earlier) wins over the local copy, whose own rows go. A deletion made here while the item first went
    up stays as it is, due under this Mac's id, which the server knows; an agent's never goes up, and
    takes the server's id to keep the agent away."""
    from items import versions

    table = TABLE[kind]
    type_ = _module(kind).TYPE if kind != AGENT else "agents"
    for old, new in id_map.items():
        if not _text(old) or not _text(new) or old == new:
            continue
        exists = _latest(storage, account, kind, new) is not None
        if kind == AGENT:
            row = storage.get_item(account, table, {"graphId": old})
            if row is not None:
                storage.delete_item(account, table, {"graphId": old})
                if not exists:
                    storage.put_item(account, table, {**row, "graphId": new})
            if exists:
                versions.delete_all(storage, account, type_, old)
            else:
                _rewrite_versions(storage, account, type_, old, new)
        else:
            if exists:
                for row in storage.query(account, table, prefix=f"{old}#"):
                    storage.delete_item(account, table, {KEY_FIELD[kind]: row[KEY_FIELD[kind]]})
                versions.delete_all(storage, account, type_, old)
            else:
                id_field = "partId" if kind == PART else "instructionId"
                _rename_prefixed(storage, account, table, KEY_FIELD[kind], f"{old}#", f"{new}#", {id_field: new})
                _rewrite_versions(storage, account, type_, old, new)
        _rewrite_references(storage, account, kind, old, new)
        tombstone = storage.get_item(account, TOMBSTONES_TABLE, {"tombstoneKey": f"{table}#{old}"})
        if tombstone is not None and kind == AGENT:
            storage.delete_item(account, TOMBSTONES_TABLE, {"tombstoneKey": f"{table}#{old}"})
            storage.put_item(account, TOMBSTONES_TABLE, {**tombstone, "tombstoneKey": f"{table}#{new}", "itemId": new})
            state.unmark(account, [(TOMBSTONES_TABLE, f"{table}#{old}")])
        if kind == AGENT:
            state.moved(account, "CodingPreferences", f"agent#{old}", f"agent#{new}")
        state.unmark(account, [(table, old)])


# --- refused tombstones -------------------------------------------------------------------

def restore_deleted(storage, state, account: str, kind: str, item_id: str) -> bool:
    """The server refused the delete for good (the item is someone else's, or a part someone else's
    instruction places): the account keeps it, so this Mac does too, from the copy its tombstone
    kept. The row is live again and not pending; its followers rows come back with it."""
    from items import versions

    table = TABLE[kind]
    key = {"tombstoneKey": f"{table}#{item_id}"}
    tombstone = storage.get_item(account, TOMBSTONES_TABLE, key)
    kept = (tombstone or {}).get("kept") if isinstance((tombstone or {}).get("kept"), dict) else None
    if tombstone is not None:
        storage.delete_item(account, TOMBSTONES_TABLE, key)
    state.unmark(account, [(TOMBSTONES_TABLE, f"{table}#{item_id}"), (table, item_id)])
    row = kept.get("row") if kept else None
    if not isinstance(row, dict) or kind == AGENT:
        logger.info("sync tombstone refused with nothing kept to restore table=%s", table)
        return False
    module = _module(kind)
    storage.put_item(account, table, row)
    version = int(row.get("version") or 1)
    if versions.get_version(storage, account, module.TYPE, item_id, version) is None:
        versions.put_version(storage, account, module.TYPE, item_id, version=version, owner_id=row.get("creator") or account,
                             author_id=row.get("creator") or account, reason=versions.BASELINE, snapshot=module.snapshot_of(row),
                             created_at=row.get("createdAt"))
    from items import parts

    for follower in kept.get("followers") or []:
        if isinstance(follower, dict) and follower.get("followerKey"):
            storage.put_item(account, parts.FOLLOWERS, follower)
    return True


# --- pull --------------------------------------------------------------------------------

def _drop_versions_above(storage, account: str, kind: str, item_id: str, version: int) -> None:
    """After a sync the server's numbering is the truth: local versions above it go (offline
    commits the server squashed into one)."""
    from items import versions

    table = TABLE[kind]
    for row in storage.query(account, table, prefix=f"{item_id}#"):
        if int(row.get("version") or 0) > version:
            storage.delete_item(account, table, {KEY_FIELD[kind]: row[KEY_FIELD[kind]]})
    type_ = _module(kind).TYPE
    for row in versions.versions_of(storage, account, type_, item_id):
        if int(row.get("version") or 0) > version:
            storage.delete_item(account, versions.TABLE, {"versionKey": row["versionKey"]})


def _stays(storage, state, account: str, kind: str, item_id: str, row: Optional[dict], updated_at: str, began: int) -> bool:
    """Whether the row stays as it is here, with a time later than the server's copy."""
    from hosts.mac.sync.rows import kept, kept_here

    if kept_here(storage, state, account, TABLE[kind], item_id, row, updated_at, began) is None:
        return False
    if kind == INSTRUCTION:
        for older in _since_edit(storage, account, item_id)[1:]:
            kept(storage, account, TABLE[kind], older, updated_at)
    return True


def _stands(state, account: str, kind: str, tombstone: dict) -> bool:
    """Whether a deletion here holds against a copy the cloud sends: until the cloud has it. A copy sent after that is
    later, whatever its time: the feed shows an item as it is when it is asked. An agent's deletion here never goes
    up, so that one ends only when the cloud deletes the agent too."""
    if kind == AGENT:
        return tombstone.get("syncOrigin") != CLOUD
    return state.is_marked(account, TOMBSTONES_TABLE, tombstone["tombstoneKey"])


def _local(storage, state, account: str, kind: str, item_id: str, client_id: Optional[str], updated_at: str, began: int):
    """What the pull finds here of an item: (its row or None, whether the server's copy may be written).
    A lost push reply left it here under the Mac's id, which it changes for the server's before anything
    of the server's is written; a deletion here stands under either id, and one that no longer does goes."""
    table = TABLE[kind]
    deletions = [found for known in dict.fromkeys((item_id, client_id)) if known
                 and (found := storage.get_item(account, TOMBSTONES_TABLE, {"tombstoneKey": f"{table}#{known}"})) is not None]
    if any(_stands(state, account, kind, tombstone) for tombstone in deletions):
        return None, False
    for tombstone in deletions:
        storage.delete_item(account, TOMBSTONES_TABLE, {"tombstoneKey": tombstone["tombstoneKey"]})
    if client_id and client_id != item_id and (row := _latest(storage, account, kind, client_id)) is not None:
        if _stays(storage, state, account, kind, client_id, row, updated_at, began):
            return row, False
        if state.is_pending(account, table, client_id) and not _after(updated_at, row.get("updatedAt")):
            return row, False
        rewrite_ids(storage, state, account, kind, {client_id: item_id})
    row = _latest(storage, account, kind, item_id)
    if _stays(storage, state, account, kind, item_id, row, updated_at, began):
        return row, False
    # What this Mac pushed comes back with the cloud's time, also where the clock here is ahead of it.
    pushed = state.is_away(account, table, item_id) and not state.is_marked(account, table, item_id)
    return row, row is None or pushed or _after(updated_at, row.get("updatedAt"))


def _apply_item(storage, state, account: str, kind: str, pulled: dict, began: int) -> int:
    from items import versions

    module = _module(kind)
    table = TABLE[kind]
    item_id, updated_at = _text(pulled.get("id")), _text(pulled.get("updatedAt"))
    if not item_id or not updated_at:
        return 0
    local, may = _local(storage, state, account, kind, item_id, _text(pulled.get("clientId")), updated_at, began)
    if not may:
        return 0
    version = pulled.get("version") if isinstance(pulled.get("version"), int) and pulled.get("version") > 0 else 1
    role = pulled.get("role") if pulled.get("role") in PULLED_ROLES else module.VIEW
    snapshot = module.snapshot_from(pulled.get("snapshot"))
    if kind == INSTRUCTION and local is not None and state.is_refused(account, table, item_id):
        deleted = _deleted_there(storage, account, item_id, _text(pulled.get("name")) or snapshot["name"], snapshot)
        if deleted is not None:
            _parts_changed(storage, account, item_id, deleted)
            return 0
    creator = account if role == module.OWNER else (local or {}).get("creator") or ""
    shared = {} if role == module.OWNER else {"role": role, **({"creatorName": pulled["creatorName"]} if _text(pulled.get("creatorName")) else {})}
    if kind == PART:
        row = {"partKey": module.row_key(item_id, version), "partId": item_id, "version": version, "creator": creator,
               "name": _text(pulled.get("name")) or snapshot["name"], "text": snapshot["text"],
               "createdAt": (local or {}).get("createdAt") or updated_at, "updatedAt": updated_at, **shared}
    else:
        from items import instructions

        content = instructions.content_of(snapshot)
        text = snapshot.get("instruction") or instructions.render(content, snapshot["frozen"])
        row = instructions._row(item_id, creator, _text(pulled.get("name")) or snapshot["name"], text, version,
                                {"blocks": content, "frozen": snapshot["frozen"]}, local)
        row.update({"createdAt": (local or {}).get("createdAt") or updated_at, "updatedAt": updated_at,
                    "instructionKey": module.row_key(item_id, version), **shared})
    _drop_versions_above(storage, account, kind, item_id, version)
    storage.put_item(account, table, row)
    # The server's copy of this version is the truth: a local version of the same number (an offline commit it squashed) takes its content.
    existing = versions.get_version(storage, account, module.TYPE, item_id, version)
    snapshot = module.snapshot_of(row)
    if existing is None or json.loads(existing["snapshot"]) != snapshot:
        versions.put_version(storage, account, module.TYPE, item_id, version=version, owner_id=creator or account,
                             author_id=(existing or {}).get("authorId") or creator or account,
                             reason=(existing or {}).get("reason") or versions.BASELINE, snapshot=snapshot,
                             created_at=(existing or {}).get("createdAt") or updated_at)
    if kind == INSTRUCTION:
        from items import instructions

        before = instructions.content_of(instructions.snapshot_of(local)) if local else []
        instructions.follower_changes(storage, account, item_id, before, instructions.content_of(module.snapshot_of(row)))
    state.unmark(account, [(table, item_id)])
    return 1


def _apply_agent(storage, state, account: str, pulled: dict, began: int) -> int:
    from items import agent_spec, agents

    graph_id, updated_at = _text(pulled.get("id")), _text(pulled.get("updatedAt"))
    if not graph_id or not updated_at or not isinstance(pulled.get("spec"), dict):
        return 0
    local, may = _local(storage, state, account, AGENT, graph_id, _text(pulled.get("clientId")), updated_at, began)
    if not may:
        return 0
    request = agent_spec.create_request(storage, account, json.dumps(pulled["spec"]), "json")
    if local is None:
        agents.create_graph_agent(storage, account, request, author_id=account, reason=agents.IMPORTED, graph_id=graph_id)
    else:
        row, stored = agents.plan_commit(storage, account, graph_id, local, agents._snapshot_of_request(request),
                                         agents._version(local) + 1, bool(local.get("isDefault")), validate=False)
        agents._commit(storage, account, row, stored, local, agents.IMPORTED)
    row = storage.get_item(account, TABLE[AGENT], {"graphId": graph_id})
    if row is not None:
        storage.put_item(account, TABLE[AGENT], {**row, "syncOrigin": CLOUD, "updatedAt": updated_at})
    state.unmark(account, [(TABLE[AGENT], graph_id)])
    return 1


def _the_cloud_deleted_agent(storage, account: str, graph_id: str) -> None:
    key = {"tombstoneKey": f"{TABLE[AGENT]}#{graph_id}"}
    tombstone = storage.get_item(account, TOMBSTONES_TABLE, key)
    if tombstone is not None:
        storage.put_item(account, TOMBSTONES_TABLE, {**tombstone, "syncOrigin": CLOUD})


def _apply_tombstone(storage, state, account: str, kind: str, item_id: str, deleted_at: Optional[str]) -> int:
    """Deleted on the server: the item goes here whatever its time, with no copy kept to restore."""
    from items import common, versions

    table = TABLE[kind]
    if kind == AGENT:
        from items import agents
        from items.common import Refused

        if _latest(storage, account, AGENT, item_id) is None:
            _the_cloud_deleted_agent(storage, account, item_id)
            return 0
        try:
            agents.delete_agent(storage, account, item_id)
        except Refused:
            return 0
        _the_cloud_deleted_agent(storage, account, item_id)
    else:
        from items import parts

        module = _module(kind)
        rows = storage.query(account, table, prefix=f"{item_id}#")
        if not rows:
            return 0
        for row in rows:
            storage.delete_item(account, table, {KEY_FIELD[kind]: row[KEY_FIELD[kind]]})
        versions.delete_all(storage, account, module.TYPE, item_id)
        if kind == PART:
            for follower in parts.followers_of(storage, account, item_id):
                parts.unplace(storage, account, item_id, follower["instructionId"])
        else:
            parts.forget_instruction(storage, account, item_id)
        if storage.get_item(account, TOMBSTONES_TABLE, {"tombstoneKey": f"{table}#{item_id}"}) is None:
            common.tombstone(storage, account, table, item_id, deleted_at)
    state.unmark(account, [(table, item_id), (TOMBSTONES_TABLE, f"{table}#{item_id}")])
    return 1


def apply_page(storage, state, account: str, page: dict, began: int) -> dict:
    """One pull page's parts, instructions, agents and their tombstones, last writer wins by
    updatedAt, but for an item written here after the run `began`, which stays; nothing written is left
    pending. Each item is compared and written in one write, so nothing written here falls in between.
    Returns what was written, per kind."""
    counts = {"parts": 0, "instructions": 0, "agents": 0, "tombstones": 0}
    apply = appliers(storage, state, account, began)
    for table in counts:
        for row in page.get(table) or []:
            if isinstance(row, dict) and (table != "tombstones" or str(row.get("table")) in KIND_OF_BODY):
                counts[table] += state.gaps.apply(account, table, row, lambda: apply[table](row))
    return counts


def appliers(storage, state, account: str, began: int) -> dict:
    """What writes one pulled item, each in one write, by the page's name for its kind."""
    from hosts.mac.sync.state import applying

    def one(fn):
        def apply(row: dict) -> int:
            with applying():
                return write_whole(storage, lambda _conn: fn(row))

        return apply

    def tombstone(row: dict) -> int:
        kind = KIND_OF_BODY[row["table"]]
        return _apply_tombstone(storage, state, account, kind, row["id"], _text(row.get("deletedAt"))) if _text(row.get("id")) else 0

    return {**{BODY[kind]: one(lambda row, kind=kind: _apply_item(storage, state, account, kind, row, began)) for kind in (PART, INSTRUCTION)},
            BODY[AGENT]: one(lambda row: _apply_agent(storage, state, account, row, began)), "tombstones": one(tombstone)}


def _after(a, b) -> bool:
    from hosts.mac.sync.rows import after

    return after(a, b)
