"""The Mac app's Build store, once, into the engine's items.

Before the engine owned the store, the app kept This Mac's Build data in
`agent-data/index.sqlite` (desktop-app/src/store/schema.ts, schema 5). At the
first launch of an engine that imports it, the app copies that file to
`<dataDir>/import/build-store.sqlite` (it creates the folder once, so it never
copies again). At boot the sidecar reads the copy and writes each row as the
proxy's item, keeping its id and its partition, then deletes the copy.

One-way and idempotent: everything is written in one transaction together
with the `build_store_imported` mark, a row already in the engine is never
overwritten, and a file with the mark set is never read again.
"""
import json
import logging
import os
import sqlite3
from typing import Callable, Optional

logger = logging.getLogger(__name__)

IMPORTED_KEY = "build_store_imported"
SNAPSHOT = os.path.join("import", "build-store.sqlite")


def snapshot_path(data_dir: str) -> str:
    return os.path.join(data_dir, SNAPSHOT)


def _text(value) -> Optional[str]:
    return value if isinstance(value, str) and value != "" else None


def _json(value, default=None):
    if not isinstance(value, str) or not value:
        return default
    try:
        return json.loads(value)
    except ValueError:
        return default


def _has_table(src: sqlite3.Connection, name: str) -> bool:
    return src.execute("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?", (name,)).fetchone() is not None


def _rows(src: sqlite3.Connection, table: str, order: str = "rowid") -> list[sqlite3.Row]:
    if not _has_table(src, table):
        return []
    return src.execute(f"SELECT * FROM {table} ORDER BY {order}").fetchall()


def put_new(storage, account_id: str, table: str, key: dict, item: dict) -> bool:
    """Writes `item` unless the partition already has a row under `key`."""
    if storage.get_item(account_id, table, key) is not None:
        return False
    storage.put_item(account_id, table, item)
    return True


def _tombstone_new(storage, account_id: str, table: str, item_id: str, deleted_at: str) -> None:
    from items import common

    if storage.get_item(account_id, common.TOMBSTONES, {"tombstoneKey": f"{table}#{item_id}"}) is None:
        common.tombstone(storage, account_id, table, item_id, deleted_at)


def import_projects(src, storage) -> int:
    from items import projects

    count = 0
    for row in _rows(src, "build_projects"):
        account = row["account_id"]
        if row["deleted_at"]:
            _tombstone_new(storage, account, projects.TABLE, row["id"], row["deleted_at"])
            continue
        count += put_new(storage, account, projects.TABLE, {"projectId": row["id"]}, {
            "projectId": row["id"], "name": row["name"], "createdAt": row["created_at"], "updatedAt": row["updated_at"],
            **({"space": "build"} if (row["space"] or "build") == "build" else {})})
    return count


def import_conversations(src, storage) -> int:
    from items import conversations

    count = 0
    for row in _rows(src, "build_conversations"):
        account = row["account_id"]
        if row["deleted_at"]:
            _tombstone_new(storage, account, conversations.TABLE, row["id"], row["deleted_at"])
            continue
        vendors = _json(row["vendors"], None)
        item = {"conversationId": row["id"], "client": "MAC_APP", "title": _text(row["title"]),
                "projectId": _text(row["project_id"]), "pinnedAt": _text(row["pinned_at"]),
                "lastReadAt": _text(row["last_read_at"]), "lastReplyAt": _text(row["last_reply_at"]),
                "agentId": _text(row["agent_id"]), "parentConversationId": _text(row["parent_conversation_id"]),
                "vendors": sorted(set(vendors)) if isinstance(vendors, list) and vendors else None,
                "createdAt": row["created_at"], "updatedAt": row["updated_at"],
                **({"space": "build"} if (row["space"] or "build") == "build" else {})}
        count += put_new(storage, account, conversations.TABLE, {"conversationId": row["id"]},
                         {k: v for k, v in item.items() if v is not None})
    return count


def import_messages(src, storage) -> int:
    from items import messages
    from turn_semantics import rows

    live = {(r["account_id"], r["id"]) for r in _rows(src, "build_conversations") if not r["deleted_at"]}
    count = 0
    for row in _rows(src, "build_messages", "conversation_id, sequence, created_at"):
        account = row["account_id"]
        if (account, row["conversation_id"]) not in live:
            continue
        keys = row.keys()
        vendor, model = _text(row["ai_vendor"]), _text(row["model"])
        item = rows.message_item({
            "messageId": row["id"], "conversationId": row["conversation_id"], "customerId": account, "client": "MAC_APP",
            "role": row["role"], "text": row["content"] or "", "previousMessageId": _text(row["previous_message_id"]),
            "sequence": int(row["sequence"] or 0),
            "aiConfig": [{"aiVendor": vendor, "model": model or ""}] if vendor else [],
            "instructionId": _text(row["instruction_id"]) if "instruction_id" in keys else None,
            "instructionVersion": _text(row["instruction_version"]) if "instruction_version" in keys else None,
            "activityJson": _text(row["activity_json"]),
            "errorJson": _text(row["error_json"]) if "error_json" in keys else None,
            "forkedFromMessageId": _text(row["forked_from_message_id"]),
        })
        item.update({"createdAt": row["created_at"], "updatedAt": row["created_at"]})
        count += put_new(storage, account, messages.TABLE, {"messageId": row["id"]}, item)
    return count


def import_local_mcp_servers(src, storage) -> int:
    from items import mcp_servers

    count = 0
    for row in _rows(src, "build_local_mcp_servers"):
        account = row["account_id"]
        if row["deleted_at"]:
            _tombstone_new(storage, account, mcp_servers.TABLE, row["id"], row["deleted_at"])
            continue
        keys = row.keys()
        count += put_new(storage, account, mcp_servers.TABLE, {"serverId": row["id"]}, {
            "serverId": row["id"], "name": row["name"], "command": row["command"], "args": _json(row["args_json"], []),
            "secretNames": _json(row["secret_names_json"], []), "tools": _json(row["tools_json"], []),
            "toolsReportedAt": _text(row["tools_reported_at"]),
            "macs": _json(row["macs_json"], []) if "macs_json" in keys else [],
            "createdAt": row["created_at"], "updatedAt": row["updated_at"]})
    return count


def import_connectors(src, storage) -> int:
    """An MCP connector becomes its one CustomerTools row, an OpenAPI connector one row per operation."""
    from items import connectors

    count = 0
    for row in _rows(src, "build_connectors"):
        account = row["account_id"]
        if row["deleted_at"]:
            continue
        base = {"credentialRef": row["credential_ref"] or "", "lastDryRunAt": "", "createdAt": row["created_at"],
                "updatedAt": row["updated_at"], "status": "active", "version": 1, "originRef": row["ref"]}
        if row["kind"] == "mcp":
            headers = _json(row["headers_json"], {}) or {}
            tools = _json(row["tools_json"], []) or []
            item = {**base, "toolId": row["id"], "name": row["id"], "label": row["label"], "provider": "mcp",
                    "description": f"The {row['label']} tools, from the MCP server at "
                                   f"{connectors.label_for(row['ref']) or row['ref']} ({len(tools)} approved "
                                   f"{'tool' if len(tools) == 1 else 'tools'}).",
                    "parameters": "", "responseTransform": "", "origin": "manual",
                    "request": json.dumps({"url": row["ref"], **({"headers": headers} if headers else {})},
                                          separators=(",", ":")),
                    "discoveredTools": json.dumps(tools, separators=(",", ":"))}
            count += put_new(storage, account, connectors.TABLE, {"toolId": row["id"]}, item)
            continue
        for operation in _json(row["operations_json"], []) or []:
            if not isinstance(operation, dict) or not isinstance(operation.get("name"), str) or not operation["name"]:
                continue
            item = {**base, "toolId": operation["name"], "name": operation["name"],
                    "description": operation.get("description") or "", "provider": "http", "origin": "openapi",
                    "parameters": connectors._json_text(operation.get("parameters")),
                    "request": connectors._json_text(operation.get("request")),
                    "responseTransform": connectors._json_text(operation.get("responseTransform")), "discoveredTools": ""}
            count += put_new(storage, account, connectors.TABLE, {"toolId": operation["name"]}, item)
    return count


def import_coding_preferences(src, storage) -> int:
    from items import coding_preferences

    count = 0
    for row in _rows(src, "build_coding_preferences"):
        account = row["account_id"]
        key = coding_preferences.scope_key(row["scope"], row["id"])
        if row["deleted_at"]:
            _tombstone_new(storage, account, coding_preferences.TABLE, key, row["deleted_at"])
            continue
        servers = [{"kind": s.get("kind"), "id": s.get("id")} for s in _json(row["mcp_servers_json"], []) or []
                   if isinstance(s, dict)]
        count += put_new(storage, account, coding_preferences.TABLE, {"scope": key}, {
            "scope": key, "level": row["level"], "setBy": row["set_by"], "setAt": row["set_at"], "mcpServers": servers,
            "updatedAt": row["updated_at"]})
    return count


# Each step reads its tables from the Build store and writes the partition's
# items, skipping a row the engine already has; it answers how many it wrote.
# Projects come before the conversations that name them.
STEPS: list[tuple[str, Callable]] = [
    ("projects", import_projects),
    ("conversations", import_conversations),
    ("messages", import_messages),
    ("local_mcp_servers", import_local_mcp_servers),
    ("connectors", import_connectors),
    ("coding_preferences", import_coding_preferences),
    ("agents", lambda src, storage: __import__("items.agents").agents.import_build_store(src, storage)),
    ("parts", lambda src, storage: __import__("items.parts").parts.import_build_store(src, storage)),
    ("instructions", lambda src, storage: __import__("items.instructions").instructions.import_build_store(src, storage)),
]


def run(database, storage, path: str) -> Optional[dict]:
    """Imports the Build store copy at `path` once; the counts per step, or None
    when there is nothing to import or it was imported before."""
    if database.meta(IMPORTED_KEY) is not None or not os.path.exists(path):
        return None
    src = sqlite3.connect(f"file:{path}?mode=ro", uri=True)
    src.row_factory = sqlite3.Row
    try:
        def write(_conn):
            counts = {name: step(src, storage) for name, step in STEPS}
            from items.common import now_iso

            database.set_meta(IMPORTED_KEY, now_iso())
            return counts

        counts = database.write(write)
    finally:
        src.close()
    try:
        os.remove(path)
    except OSError:
        logger.warning("The imported Build store copy could not be removed", exc_info=True)
    logger.info("Build store imported: %s", counts)
    return counts
