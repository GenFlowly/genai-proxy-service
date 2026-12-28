"""Mac-run MCP servers (LocalMcpServerService): how to start each one and the
names of its secrets, never a value; the tools a run last reported. Rows of
CustomerLocalMcpServers keyed by serverId. Fields this module doesn't know
(a setting another feature keeps on the server) are kept as they are.

Such a server can reach the person's files and local databases, which a cloud
agent never could. Whether an agent's call to one asks first is decided here
(asks_before_use): it does unless the person turned the question off."""
import json
import re
import uuid
from typing import Optional

from items import common
from items.common import Refused
from items.secret_shapes import holds_plain_secret

TABLE = "CustomerLocalMcpServers"
MAX_TEXT = 1_000
MAX_ARGS = 64
MAX_SECRETS = 32
MAX_TOOLS = 500
MAX_TOOL_NAME = 200
MAX_TOOL_DESCRIPTION = 2_000
MAX_TOOL_SCHEMA = 16_000
ASKS = "askBeforeAgentUse"
SECRET_NAME = re.compile(r"^[A-Z_][A-Z0-9_]{0,127}$")
_FIELDS = ("serverId", "name", "command", "args", "secretNames", "tools", "toolsReportedAt", "macs",
           "createdAt", "updatedAt", "customerId")


def new_id() -> str:
    return f"lms_{uuid.uuid4().hex}"


def asks_before_use(row: dict) -> bool:
    """Whether an agent's call to one of the server's tools waits for the person: always, but for an explicit false."""
    return row.get(ASKS) is not False


def server_of(row: dict) -> dict:
    """LocalMcpServer as the proxy serializes it, with any extra setting the row keeps."""
    extra = {k: v for k, v in row.items() if k not in _FIELDS}
    return {"id": row["serverId"], "name": row.get("name") or "", "command": row.get("command") or "",
            "args": list(row.get("args") or []), "secretNames": list(row.get("secretNames") or []),
            "tools": [{"name": t.get("name"), "description": t.get("description")} for t in row.get("tools") or []],
            "toolsReportedAt": row.get("toolsReportedAt"), "createdAt": row.get("createdAt") or "",
            "updatedAt": row.get("updatedAt") or "", "macs": list(row.get("macs") or []), **extra,
            ASKS: asks_before_use(row)}


def tool_record(row: dict) -> dict:
    """The server as a tool record agents bind (graph_tools/providers/host_mcp_tool.py): its tools are `<server>_<tool>`."""
    return {"toolId": f"host_mcp:{row['serverId']}", "name": row.get("name") or row["serverId"], "provider": "host_mcp",
            "status": "active", "serverId": row["serverId"], "discoveredTools": list(row.get("tools") or []),
            ASKS: asks_before_use(row)}


def _strings(value) -> Optional[list]:
    return value if isinstance(value, list) and all(isinstance(v, str) for v in value) else None


def validated(body) -> dict:
    """The saved fields, checked as the proxy checks them; unknown fields are left to the caller."""
    if not isinstance(body, dict):
        raise Refused(400, "INVALID_REQUEST_FORMAT")
    name = body["name"].strip() if isinstance(body.get("name"), str) else ""
    if not 1 <= len(name) <= 64:
        raise Refused(400, "LOCAL_MCP_SERVER_NAME_INVALID")
    command = body["command"].strip() if isinstance(body.get("command"), str) else ""
    if not 1 <= len(command) <= MAX_TEXT:
        raise Refused(400, "LOCAL_MCP_SERVER_COMMAND_INVALID")
    args = [] if body.get("args") is None else _strings(body.get("args"))
    if args is None or len(args) > MAX_ARGS or any(len(a) > MAX_TEXT for a in args):
        raise Refused(400, "LOCAL_MCP_SERVER_ARGS_INVALID")
    if any(holds_plain_secret("", a) for a in args):
        raise Refused(400, "LOCAL_MCP_SERVER_ARG_SECRET")
    names = [] if body.get("secretNames") is None else _strings(body.get("secretNames"))
    if names is None:
        raise Refused(400, "LOCAL_MCP_SERVER_SECRET_NAME_INVALID")
    secret_names = list(dict.fromkeys(n.strip() for n in names))
    if len(secret_names) > MAX_SECRETS or not all(SECRET_NAME.match(n) for n in secret_names):
        raise Refused(400, "LOCAL_MCP_SERVER_SECRET_NAME_INVALID")
    return {"name": name, "command": command, "args": args, "secretNames": secret_names}


def _extras(body: dict) -> dict:
    """The settings the body adds beside the definition (askBeforeAgentUse, say), kept as they are. Only
    a plain flag, number or text is a setting; anything that could carry a value (a map of env values,
    a key-shaped text) is refused, so no value is ever kept."""
    known = {"id", "name", "command", "args", "secretNames", "tools", "toolsReportedAt", "macs", "createdAt", "updatedAt",
             "customerId", "serverId"}
    out = {}
    for key, value in body.items():
        if key in known:
            continue
        if not isinstance(value, (bool, int, float, str)) or (isinstance(value, str) and holds_plain_secret(key, value)):
            raise Refused(400, "INVALID_REQUEST_FORMAT")
        out[key] = value
    return out


def get(storage, account_id: str, server_id: str) -> Optional[dict]:
    return storage.get_item(account_id, TABLE, {"serverId": server_id}) if server_id else None


def rows(storage, account_id: str) -> list[dict]:
    return sorted(storage.query(account_id, TABLE), key=lambda r: ((r.get("name") or "").lower(), r["serverId"]))


def listing(storage, account_id: str) -> dict:
    return {"servers": [server_of(r) for r in rows(storage, account_id)]}


def one(storage, account_id: str, server_id: str) -> dict:
    row = get(storage, account_id, server_id)
    if row is None:
        raise Refused(404, "LOCAL_MCP_SERVER_NOT_FOUND", id=server_id)
    return server_of(row)


def _require_free_name(storage, account_id: str, name: str, except_id: Optional[str]) -> None:
    if any(r["serverId"] != except_id and (r.get("name") or "").lower() == name.lower() for r in rows(storage, account_id)):
        raise Refused(409, "LOCAL_MCP_SERVER_NAME_TAKEN", name=name)


def create(storage, account_id: str, body) -> dict:
    """POST /local-mcp-servers -> 201."""
    fields = validated(body)
    _require_free_name(storage, account_id, fields["name"], None)
    stamp = common.now_iso()
    row = {"serverId": new_id(), **fields, "tools": [], "toolsReportedAt": None, "macs": [], "createdAt": stamp,
           "updatedAt": stamp, **_extras(body)}
    storage.put_item(account_id, TABLE, row)
    return server_of(row)


def update(storage, account_id: str, server_id: str, body) -> dict:
    """PUT /local-mcp-servers/{id}: a changed command or arguments forgets the tools until a run reports them."""
    current = get(storage, account_id, server_id)
    if current is None:
        raise Refused(404, "LOCAL_MCP_SERVER_NOT_FOUND", id=server_id)
    fields = validated(body)
    _require_free_name(storage, account_id, fields["name"], server_id)
    changed = fields["command"] != current.get("command") or fields["args"] != list(current.get("args") or [])
    row = {**current, **fields, **_extras(body), "updatedAt": common.now_iso(),
           **({"tools": [], "toolsReportedAt": None} if changed else {})}
    storage.put_item(account_id, TABLE, row)
    return server_of(row)


def delete(storage, account_id: str, server_id: str) -> None:
    """DELETE /local-mcp-servers/{id} -> 204: every coding preference that allowed it forgets it."""
    from items import coding_preferences

    if get(storage, account_id, server_id) is None:
        raise Refused(404, "LOCAL_MCP_SERVER_NOT_FOUND", id=server_id)
    storage.delete_item(account_id, TABLE, {"serverId": server_id})
    coding_preferences.forget_server(storage, account_id, {"kind": "local", "id": server_id})
    common.tombstone(storage, account_id, TABLE, server_id)


def _is_schema(value) -> bool:
    return isinstance(value, dict) and value.get("type") == "object" and len(json.dumps(value)) <= MAX_TOOL_SCHEMA


def report_tools(storage, account_id: str, server_id: str, body) -> dict:
    """PUT /local-mcp-servers/{id}/tools {tools: [{name, description?, inputSchema?}]}: what the server offered on its
    last start. The schema is for the agents that call the tool: the page's list and sync go without it."""
    tools = body.get("tools") if isinstance(body, dict) else None
    if not isinstance(tools, list):
        raise Refused(400, "INVALID_REQUEST_FORMAT")
    clean = []
    for tool in tools:
        name = tool.get("name") if isinstance(tool, dict) else None
        if not isinstance(name, str) or not name.strip() or len(name) > MAX_TOOL_NAME:
            raise Refused(400, "LOCAL_MCP_SERVER_TOOLS_INVALID")
        description, schema = tool.get("description"), tool.get("inputSchema")
        clean.append({"name": name.strip(),
                      "description": description[:MAX_TOOL_DESCRIPTION] if isinstance(description, str) else None,
                      **({"inputSchema": schema} if _is_schema(schema) else {})})
    if len(clean) > MAX_TOOLS:
        raise Refused(400, "LOCAL_MCP_SERVER_TOOLS_INVALID")
    current = get(storage, account_id, server_id)
    if current is None:
        raise Refused(404, "LOCAL_MCP_SERVER_NOT_FOUND", id=server_id)
    stamp = common.now_iso()
    row = {**current, "tools": clean, "toolsReportedAt": stamp, "updatedAt": stamp}
    storage.put_item(account_id, TABLE, row)
    return server_of(row)
