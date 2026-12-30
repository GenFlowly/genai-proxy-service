"""The settings in the sync: remote connectors (CustomerTools rows, an MCP server
one row, an OpenAPI spec one per operation), Mac-run servers and coding
preferences go up last, after everything they may name, and this Mac's
`macKeys` (which Mac-run servers it holds every secret of) with them, only when
it changed. A pull answers all three as one snapshot whenever its hash isn't
the one this Mac sent: the snapshot is applied whole, and a row missing from it
was removed, unless it is pending here, this Mac's own (a bundled agent's
preference) or one the server refused (its mark says so, until it is changed
here again). Key values never come this way: the cloud's connector
keys are Electron's to upload, sealed, and the snapshot only says which
connectors have one (`cloud`, kept on the row for Electron to read) and which
keys the cloud has, since when (`connectorKeys`, kept beside the rows for it).
"""
import json
import logging
from typing import Callable, Optional

from hosts.mac.sync import gaps
from hosts.mac.sync import state as sync_state
from hosts.mac.sync.state import TOMBSTONES_TABLE, applying, key_of
from ports.storage import TABLE_KEYS

logger = logging.getLogger(__name__)

CONNECTORS, SERVERS, PREFERENCES = sync_state.SETTINGS_TABLES
WIRE = {CONNECTORS: "connectors", SERVERS: "localMcpServers", PREFERENCES: "codingPreferences"}
TABLE_OF_WIRE = {wire: table for table, wire in WIRE.items()}
MAC_KEYS = "macKeys"
# The snapshot's word for a connector whose key the cloud holds.
CLOUD = "cloud"
# engine_meta, per account: the snapshot's `connectorKeys` as {name: savedAt}, or null where the server doesn't say.
META_CONNECTOR_KEYS = "cloud_connector_keys:{partition}"
BUNDLED_PREFERENCE = "agent#bundled:"


def _text(value) -> Optional[str]:
    return value if isinstance(value, str) and value else None


def _json(value, default):
    from items import common

    parsed = common.json_or_none(value) if isinstance(value, str) else value
    return parsed if parsed is not None else default


# --- connectors as rows and back ------------------------------------------------------------

def connector_id_of(row: dict) -> Optional[str]:
    """The connector a tool row belongs to: an MCP server's name, a spec's slug; None for a tool that isn't a connector."""
    from items import connectors

    if (row.get("provider") or "").lower() == "mcp":
        return row["name"]
    if row.get("origin") == "openapi" and row.get("originRef"):
        return connectors.slug_for(row["originRef"])
    return None


def connector_rows(storage, account: str, connector_id: str) -> list[dict]:
    rows = [r for r in storage.query(account, CONNECTORS) if connector_id_of(r) == connector_id]
    return sorted(rows, key=lambda r: r["name"])


def connector_row(rows: list[dict]) -> dict:
    """A connector as the push carries it, from its tool rows."""
    from items import connectors

    first = rows[0]
    if (first.get("provider") or "").lower() == "mcp":
        request = _json(first.get("request"), {})
        headers = request.get("headers") if isinstance(request, dict) and isinstance(request.get("headers"), dict) else {}
        tools = [{"name": t.get("name"), "description": t.get("description") or "", **({"inputSchema": t["inputSchema"]} if isinstance(t.get("inputSchema"), dict) else {})}
                 for t in _json(first.get("discoveredTools"), []) if isinstance(t, dict)]
        return {"id": first["name"], "kind": "mcp", "label": first.get("label") or first["name"], "ref": first.get("originRef") or "",
                "credentialRef": first.get("credentialRef") or "", "headers": headers, "tools": tools, "updatedAt": first.get("updatedAt")}
    ref = first["originRef"]
    operations = []
    for row in rows:
        operation = {"name": row["name"], "description": row.get("description") or ""}
        for field in ("parameters", "request", "responseTransform"):
            value = _json(row.get(field), None)
            if value is not None:
                operation[field] = value
        operations.append(operation)
    return {"id": connectors.slug_for(ref), "kind": "openapi", "label": connectors.label_for(ref) or ref, "ref": ref,
            "credentialRef": next((r.get("credentialRef") for r in rows if r.get("credentialRef")), ""),
            "operations": operations, "updatedAt": max(r.get("updatedAt") or "" for r in rows)}


def server_row(row: dict) -> dict:
    from items import mcp_servers

    server = mcp_servers.server_of(row)
    return {"id": server["id"], "name": server["name"], "command": server["command"], "args": server["args"],
            "secretNames": server["secretNames"], "tools": server["tools"], "toolsReportedAt": server["toolsReportedAt"],
            "updatedAt": server["updatedAt"]}


def preference_row(row: dict) -> dict:
    scope, _, item_id = row["scope"].partition("#")
    return {"scope": scope, "id": item_id, "level": row.get("level"),
            "mcpServers": [{"kind": s.get("kind"), "id": s.get("id")} for s in row.get("mcpServers") or []],
            "updatedAt": row.get("updatedAt") or row.get("setAt")}


# --- push ---------------------------------------------------------------------------------

def add_settings(storage, state, account: str, requeued: set, fits: Callable[[object, int], bool], body: dict, pushed: list,
                 named: bool, mac_keys: Optional[dict], marks: dict) -> Optional[str]:
    """The pending connectors, Mac-run servers, this Mac's keys and (when `named`: everything a
    preference may name went in this push or is up already) the preferences, into `body`. `marks` are
    the ones read before the rows. Returns the macKeys row's JSON when it went, for the client to remember what it told the server."""
    import json

    stale: list[tuple[str, str]] = []
    rows = 0
    sent: set[str] = set()
    for pk in state.pending(account, CONNECTORS):
        row = storage.get_item(account, CONNECTORS, key_of(CONNECTORS, pk))
        connector_id = connector_id_of(row) if row is not None else None
        if row is not None and connector_id is None:
            state.refuse(account, [(CONNECTORS, pk)], sync_state.NO_PLACE, marks)
            continue
        if row is None:
            stale.append((CONNECTORS, pk))
            continue
        if connector_id in sent:
            pushed.append((CONNECTORS, pk))
            continue
        group = connector_rows(storage, account, connector_id)
        wire = connector_row(group)
        if not fits(wire, rows):
            named = False
            break
        body.setdefault(WIRE[CONNECTORS], []).append(wire)
        sent.add(connector_id)
        pushed.append((CONNECTORS, pk))
        rows += 1
    rows = 0
    servers_in = True
    for pk in state.pending(account, SERVERS):
        row = storage.get_item(account, SERVERS, key_of(SERVERS, pk))
        if row is None:
            stale.append((SERVERS, pk))
            continue
        wire = server_row(row)
        if not fits(wire, rows):
            named = servers_in = False
            break
        body.setdefault(WIRE[SERVERS], []).append(wire)
        pushed.append((SERVERS, pk))
        rows += 1
    said = None
    if mac_keys is not None and servers_in and fits(mac_keys, 0):
        body[MAC_KEYS] = [mac_keys]
        said = json.dumps(mac_keys, sort_keys=True)
    rows = 0
    for pk in state.pending(account, PREFERENCES):
        row = storage.get_item(account, PREFERENCES, key_of(PREFERENCES, pk))
        if row is None or pk.startswith(BUNDLED_PREFERENCE):
            stale.append((PREFERENCES, pk))
            continue
        if not named or f"{PREFERENCES}:{pk}" in requeued:
            continue
        wire = preference_row(row)
        if not fits(wire, rows):
            break
        body.setdefault(WIRE[PREFERENCES], []).append(wire)
        pushed.append((PREFERENCES, pk))
        rows += 1
    if stale:
        state.unmark(account, stale, marks)
    return said


def servers_with_secret_names(storage, account: str) -> list[dict]:
    from items import mcp_servers

    return [{"id": r["serverId"], "secretNames": list(r.get("secretNames") or [])} for r in mcp_servers.rows(storage, account)]


def mac_keys_row(device: Optional[dict], held: list[str]) -> Optional[dict]:
    """This Mac's macKeys row: the Mac-run servers it holds every secret of (Electron's vault says
    which); None without a Mac to name."""
    if not device or not _text(device.get("id")) or not _text(device.get("name")):
        return None
    return {"deviceId": device["id"], "deviceName": device["name"].strip()[:128], "localMcpServers": sorted(set(held))}


# --- the server's answer -----------------------------------------------------------------------

def rows_of_refusal(storage, account: str, table: str, item_id: str) -> list[tuple[str, str]]:
    """The storage keys a settings refusal is about: a connector's tool rows, a server, a preference."""
    if table == CONNECTORS:
        return [(CONNECTORS, r["toolId"]) for r in connector_rows(storage, account, item_id)]
    return [(table, item_id)]


def rename_connectors(storage, state, account: str, id_map: dict) -> None:
    """The server keeps a connector under another id (its name was taken): the MCP row and every
    preference naming it follow, and so does what waits to go up of it, its deletion here included; a
    spec's id is its slug here already."""
    from items import connectors

    for old, new in id_map.items():
        if not _text(old) or not _text(new) or old == new:
            continue
        row = connectors.mcp_row(storage, account, old)
        if row is not None:
            storage.delete_item(account, CONNECTORS, {"toolId": old})
            if storage.get_item(account, CONNECTORS, {"toolId": new}) is None:
                storage.put_item(account, CONNECTORS, {**row, "toolId": new, "name": new})
            state.moved(account, CONNECTORS, old, new)
        tombstone = storage.get_item(account, TOMBSTONES_TABLE, {"tombstoneKey": f"{CONNECTORS}#{old}"})
        if row is None and tombstone is not None:
            storage.delete_item(account, TOMBSTONES_TABLE, {"tombstoneKey": f"{CONNECTORS}#{old}"})
            storage.put_item(account, TOMBSTONES_TABLE, {**tombstone, "tombstoneKey": f"{CONNECTORS}#{new}", "itemId": new})
            state.moved(account, TOMBSTONES_TABLE, f"{CONNECTORS}#{old}", f"{CONNECTORS}#{new}")
        for preference in storage.query(account, PREFERENCES):
            servers = preference.get("mcpServers") or []
            renamed = [{**s, "id": new} if s.get("kind") == "connector" and s.get("id") == old else s for s in servers]
            if renamed != servers:
                storage.put_item(account, PREFERENCES, {**preference, "mcpServers": renamed})


def clamp(storage, account: str, table: str, item_id: str, updated_at: str, since: set) -> None:
    """The server kept a row with its own time (a clock too far ahead): the row takes it, but one written `since`."""
    for key_table, pk in rows_of_refusal(storage, account, table, item_id):
        row = storage.get_item(account, key_table, key_of(key_table, pk))
        if row is not None and (key_table, pk) not in since:
            storage.put_item(account, key_table, {**row, "updatedAt": updated_at})


# --- pull: the snapshot ----------------------------------------------------------------------

def _kept(storage, state, account: str, table: str, rows: list[dict], updated_at: str, began: int) -> list[dict]:
    """The rows as they stay when this Mac changed one of them after the run began, or later than the cloud
    did, and hasn't pushed it yet (the push settles it); none when the cloud's copy comes in."""
    from hosts.mac.sync.rows import after, kept_here

    pks = [row[TABLE_KEYS[table]] for row in rows]
    here = [kept_here(storage, state, account, table, pk, row, updated_at, began) for pk, row in zip(pks, rows)]
    if any(here):
        return [kept or row for kept, row in zip(here, rows)]
    if any(state.is_pending(account, table, pk) for pk in pks) and not any(after(updated_at, r.get("updatedAt")) for r in rows):
        return rows
    return []


def _pending_delete(state, account: str, table: str, item_id: str) -> bool:
    return state.is_pending(account, TOMBSTONES_TABLE, f"{table}#{item_id}")


def _apply_connector(storage, state, account: str, pulled: dict, began: int) -> int:
    from items import connectors
    from items.connectors import CLOUD_KEY

    connector_id, ref, updated_at = _text(pulled.get("id")), pulled.get("ref"), _text(pulled.get("updatedAt"))
    kind = pulled.get("kind")
    if not connector_id or not isinstance(ref, str) or not updated_at or kind not in ("mcp", "openapi"):
        return 0
    if _pending_delete(state, account, CONNECTORS, connector_id):
        return 0
    local = connector_rows(storage, account, connector_id)
    credential_ref = pulled.get("credentialRef") if isinstance(pulled.get("credentialRef"), str) else ""
    cloud = pulled.get(CLOUD) is True
    if kept := _kept(storage, state, account, CONNECTORS, local, updated_at, began):
        for row in kept:
            if row.get("credentialRef", "") == credential_ref:
                storage.put_item(account, CONNECTORS, {**row, CLOUD_KEY: cloud})
        return 0
    created_at = min((r.get("createdAt") or updated_at for r in local), default=updated_at)
    if kind == "mcp":
        headers = {k: v for k, v in (pulled.get("headers") or {}).items() if isinstance(v, str)} if isinstance(pulled.get("headers"), dict) else {}
        tools = [{"name": t["name"], "description": t.get("description") if isinstance(t.get("description"), str) else "",
                  **({"inputSchema": t["inputSchema"]} if isinstance(t.get("inputSchema"), dict) else {})}
                 for t in pulled.get("tools") or [] if isinstance(t, dict) and _text(t.get("name"))]
        label = connectors.short_label(_text(pulled.get("label")) or connectors.label_for(ref) or connector_id)
        import json

        row = {**(local[0] if local else {}), "toolId": connector_id, "name": connector_id,
               "description": f"The {label} tools, from the MCP server at {connectors.label_for(ref) or ref} "
                              f"({len(tools)} approved {'tool' if len(tools) == 1 else 'tools'}).",
               "parameters": "", "provider": "mcp", "request": json.dumps({"url": ref, **({"headers": headers} if headers else {})}, separators=(",", ":")),
               "credentialRef": credential_ref, "responseTransform": "", "status": "active",
               "version": int((local[0] if local else {}).get("version") or 0) + 1, "origin": "manual", "originRef": ref,
               "lastDryRunAt": "", "discoveredTools": json.dumps(tools, separators=(",", ":")), "label": label,
               "createdAt": created_at, "updatedAt": updated_at, CLOUD_KEY: cloud}
        storage.put_item(account, CONNECTORS, row)
        state.unmark(account, [(CONNECTORS, connector_id)])
        return 1
    import json

    def text(value) -> str:
        return "" if value is None else json.dumps(value, separators=(",", ":"))

    kept = set()
    for operation in pulled.get("operations") or []:
        if not isinstance(operation, dict) or not _text(operation.get("name")):
            continue
        name = operation["name"]
        kept.add(name)
        before = next((r for r in local if r["name"] == name), {})
        row = {**before, "toolId": name, "name": name,
               "description": operation.get("description") if isinstance(operation.get("description"), str) else "",
               "parameters": text(operation.get("parameters")), "provider": "http", "request": text(operation.get("request")),
               "credentialRef": credential_ref, "responseTransform": text(operation.get("responseTransform")), "status": "active",
               "version": int(before.get("version") or 0) + 1, "origin": "openapi", "originRef": ref, "lastDryRunAt": "",
               "discoveredTools": "", "createdAt": before.get("createdAt") or updated_at, "updatedAt": updated_at, CLOUD_KEY: cloud}
        storage.put_item(account, CONNECTORS, row)
    for row in local:
        if row["name"] not in kept:
            storage.delete_item(account, CONNECTORS, {"toolId": row["toolId"]})
    state.unmark(account, [(CONNECTORS, r["toolId"]) for r in local] + [(CONNECTORS, name) for name in kept])
    return 1 if kept else 0



def _apply_server(storage, state, account: str, pulled: dict, began: int) -> int:
    from items import connectors

    server_id, updated_at = _text(pulled.get("id")), _text(pulled.get("updatedAt"))
    if not server_id or not updated_at or not isinstance(pulled.get("name"), str) or not isinstance(pulled.get("command"), str):
        return 0
    if _pending_delete(state, account, SERVERS, server_id):
        return 0
    local = storage.get_item(account, SERVERS, {"serverId": server_id})
    macs = [{"id": m["id"], "name": m["name"]} for m in pulled.get("macs") or []
            if isinstance(m, dict) and _text(m.get("id")) and isinstance(m.get("name"), str)]
    if kept := _kept(storage, state, account, SERVERS, [local] if local else [], updated_at, began):
        storage.put_item(account, SERVERS, {**kept[0], "macs": macs})
        return 0
    # The wire has no argument schemas: the ones reported on this Mac stay with the tools of the same command.
    same = local and [local.get("command"), local.get("args") or []] == [pulled["command"], pulled.get("args") or []]
    schemas = {t["name"]: {"inputSchema": t["inputSchema"]} for t in local.get("tools") or [] if "inputSchema" in t} if same else {}
    tools = [{"name": t["name"], "description": t.get("description") if isinstance(t.get("description"), str) else None,
              **schemas.get(t["name"], {})}
             for t in pulled.get("tools") or [] if isinstance(t, dict) and _text(t.get("name"))]
    row = {**(local or {}), "serverId": server_id, "name": connectors.short_label(pulled["name"]), "command": pulled["command"],
           "args": [a for a in pulled.get("args") or [] if isinstance(a, str)],
           "secretNames": [n for n in pulled.get("secretNames") or [] if isinstance(n, str)], "tools": tools,
           "toolsReportedAt": _text(pulled.get("toolsReportedAt")), "macs": macs,
           "createdAt": (local or {}).get("createdAt") or updated_at, "updatedAt": updated_at}
    storage.put_item(account, SERVERS, row)
    state.unmark(account, [(SERVERS, server_id)])
    return 1


def _apply_preference(storage, state, account: str, pulled: dict, began: int) -> int:
    from items import coding_preferences

    scope, item_id, level, updated_at = pulled.get("scope"), _text(pulled.get("id")), _text(pulled.get("level")), _text(pulled.get("updatedAt"))
    if scope not in coding_preferences.SCOPES or not item_id or not level or not updated_at:
        return 0
    pk = coding_preferences.scope_key(scope, item_id)
    if _pending_delete(state, account, PREFERENCES, pk):
        return 0
    local = storage.get_item(account, PREFERENCES, {"scope": pk})
    if _kept(storage, state, account, PREFERENCES, [local] if local else [], updated_at, began):
        return 0
    servers = [{"kind": s["kind"], "id": s["id"]} for s in pulled.get("mcpServers") or []
               if isinstance(s, dict) and s.get("kind") in coding_preferences.KINDS and _text(s.get("id"))]
    row = {"scope": pk, "level": level, "setBy": account, "setAt": updated_at, "mcpServers": servers, "updatedAt": updated_at}
    storage.put_item(account, PREFERENCES, row)
    state.unmark(account, [(PREFERENCES, pk)])
    return 1


def _removable(state, account: str, table: str, pk: str) -> bool:
    return not state.is_marked(account, table, pk)


def _keep_connector_keys(storage, account: str, rows) -> None:
    """Also that the server doesn't say, so that the settings aren't asked for again for it."""
    said = None
    if isinstance(rows, list):
        said = {row["credentialRef"]: row["savedAt"] for row in rows
                if isinstance(row, dict) and _text(row.get("credentialRef")) and _text(row.get("savedAt"))}
    storage.db.set_meta(META_CONNECTOR_KEYS.format(partition=account), json.dumps(said))


def connector_keys(storage, account: str) -> Optional[dict]:
    """The connector keys the account's last settings snapshot said the cloud has: by name, the `savedAt` of
    each as the server wrote it. None where it didn't say, or none came yet."""
    kept = storage.db.meta(META_CONNECTOR_KEYS.format(partition=account))
    return None if kept is None else json.loads(kept)


def known_hash(storage, state, account: str) -> Optional[str]:
    """The hash of the snapshot that is applied, for a pull to leave the same one out. None while the one that
    was applied didn't bring the connector keys here: an earlier version of this engine left them."""
    known = storage.db.meta(META_CONNECTOR_KEYS.format(partition=account)) is not None
    return state.get(account)["settings_hash"] if known else None


def apply_snapshot(storage, state, account: str, settings: dict, began: int) -> dict:
    """The pull's settings snapshot: every connector, Mac-run server and coding preference the account
    has is written, unless this Mac changed it after the run `began`, or later than the cloud did, and
    hasn't pushed that yet; a row of the partition the snapshot doesn't name was removed there, unless it
    is pending, refused, or this Mac's own. All of it in one write, so nothing written here falls in
    between. Returns the counts and what the removals leave for Electron's vault: the account's keys none
    of its connectors uses any more, and each removed server's secret names."""
    with applying():
        return storage.db.write(lambda _conn: _snapshot(storage, state, account, settings, began))


def appliers(storage, state, account: str, began: int) -> dict:
    """What writes one connector, Mac-run server or coding preference, each in one write, by the snapshot's name for its kind."""
    def one(fn):
        def apply(row: dict) -> int:
            with applying():
                return storage.db.write(lambda _conn: fn(storage, state, account, row, began))

        return apply

    return {WIRE[CONNECTORS]: one(_apply_connector), WIRE[SERVERS]: one(_apply_server), WIRE[PREFERENCES]: one(_apply_preference)}


def _snapshot(storage, state, account: str, settings: dict, began: int) -> dict:
    out = {"written": 0, "removed": 0, "removedKeys": [], "removedServers": []}
    # The snapshot is all of them: what an earlier one left to apply is in it, or was removed.
    state.gaps.drop(account, gaps.SETTINGS)
    _keep_connector_keys(storage, account, settings.get("connectorKeys"))
    seen = set()
    for pulled in settings.get("connectors") or []:
        if isinstance(pulled, dict) and _text(pulled.get("id")):
            seen.add(pulled["id"])
            out["written"] += state.gaps.apply(account, "connectors", pulled, lambda: _apply_connector(storage, state, account, pulled, began))
    removed_refs = set()
    for row in storage.query(account, CONNECTORS):
        connector_id = connector_id_of(row)
        if connector_id is None or connector_id in seen or not _removable(state, account, CONNECTORS, row["toolId"]):
            continue
        storage.delete_item(account, CONNECTORS, {"toolId": row["toolId"]})
        if row.get("credentialRef"):
            removed_refs.add(row["credentialRef"])
        out["removed"] += 1
    if removed_refs:
        # The account's own connectors alone: Electron keeps a key per account, and another account's of that name is not this one.
        in_use = {row.get("credentialRef") for row in storage.query(account, CONNECTORS)}
        out["removedKeys"] = sorted(removed_refs - in_use)
    seen = set()
    for pulled in settings.get("localMcpServers") or []:
        if isinstance(pulled, dict) and _text(pulled.get("id")):
            seen.add(pulled["id"])
            out["written"] += state.gaps.apply(account, "localMcpServers", pulled, lambda: _apply_server(storage, state, account, pulled, began))
    for row in storage.query(account, SERVERS):
        if row["serverId"] in seen or not _removable(state, account, SERVERS, row["serverId"]):
            continue
        storage.delete_item(account, SERVERS, {"serverId": row["serverId"]})
        out["removedServers"].append({"id": row["serverId"], "secretNames": list(row.get("secretNames") or [])})
        out["removed"] += 1
    seen = set()
    for pulled in settings.get("codingPreferences") or []:
        if isinstance(pulled, dict) and isinstance(pulled.get("scope"), str) and _text(pulled.get("id")):
            seen.add(f"{pulled['scope']}#{pulled['id']}")
            out["written"] += state.gaps.apply(account, "codingPreferences", pulled, lambda: _apply_preference(storage, state, account, pulled, began))
    for row in storage.query(account, PREFERENCES):
        pk = row["scope"]
        if pk in seen or pk.startswith(BUNDLED_PREFERENCE) or not _removable(state, account, PREFERENCES, pk):
            continue
        storage.delete_item(account, PREFERENCES, {"scope": pk})
        out["removed"] += 1
    return out
