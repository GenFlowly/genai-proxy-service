"""Coding preferences (CodingPreferenceService): what a coding agent may do
per chat, project or agent, and the MCP servers it may use there.
CodingPreferences rows keyed by scope `<chat|project|agent>#<id>`."""
from typing import Optional

from items import common
from items.common import Refused

TABLE = "CodingPreferences"
SCOPES = ("chat", "project", "agent")
LEVELS = ("read", "edit", "edit_and_run")
KINDS = ("connector", "local")
SYSTEM = "System"


def scope_key(scope: str, item_id: str) -> str:
    return f"{scope}#{item_id}"


def _scope(code: str) -> str:
    if code not in SCOPES:
        raise Refused(400, "CODING_PREFERENCE_SCOPE_INVALID", scope=code)
    return code


def _row(storage, account_id: str, scope: str, item_id: str) -> Optional[dict]:
    return storage.get_item(account_id, TABLE, {"scope": scope_key(scope, item_id)})


def _agent(storage, account_id: str, graph_id: str) -> Optional[dict]:
    for owner in (account_id, SYSTEM):
        row = storage.get_item(owner, "CustomerGraphs", {"graphId": graph_id})
        if row is not None:
            return row
    return None


def _target_name(storage, account_id: str, scope: str, item_id: str, *, required: bool):
    """The chat's, project's or agent's name; 404 when `required` and the partition can't see it."""
    from items import conversations, projects

    if scope == "chat":
        row = conversations.get(storage, account_id, item_id)
        if row is None and required:
            raise Refused(404, "CONVERSATION_NOT_FOUND")
        return (row or {}).get("title")
    if scope == "project":
        row = projects.get(storage, account_id, item_id)
        if row is None and required:
            raise Refused(404, "PROJECT_NOT_FOUND")
        return (row or {}).get("name")
    row = _agent(storage, account_id, item_id)
    if row is None and required:
        raise Refused(404, "AGENT_GRAPH_NOT_FOUND", graphId=item_id)
    return (row or {}).get("name")


def preference_of(storage, account_id: str, row: dict, name=None, *, named: bool = True) -> dict:
    scope, _, item_id = row["scope"].partition("#")
    return {"scope": scope, "id": item_id, "level": row.get("level"), "setBy": row.get("setBy") or account_id,
            "setAt": row.get("setAt") or "",
            "name": name if not named else _target_name(storage, account_id, scope, item_id, required=False),
            "mcpServers": [{"kind": s.get("kind"), "id": s.get("id")} for s in row.get("mcpServers") or []]}


def listing(storage, account_id: str) -> dict:
    """GET /coding-preferences: every saved preference with its chat's, project's or agent's name."""
    rows = sorted(storage.query(account_id, TABLE), key=lambda r: r["scope"])
    return {"preferences": [preference_of(storage, account_id, r) for r in rows]}


def one(storage, account_id: str, scope: str, item_id: str) -> dict:
    scope = _scope(scope)
    row = _row(storage, account_id, scope, item_id)
    if row is None:
        raise Refused(404, "CODING_PREFERENCE_NOT_FOUND", scope=scope)
    return preference_of(storage, account_id, row)


def _servers(storage, account_id: str, refs) -> list[dict]:
    """The servers, distinct, each the partition's own MCP connector or Mac-run server (requireServers)."""
    from items import connectors, mcp_servers

    if not isinstance(refs, list):
        raise Refused(400, "INVALID_REQUEST_FORMAT")
    out: list[dict] = []
    for ref in refs:
        if (not isinstance(ref, dict) or set(ref) - {"kind", "id"} or not isinstance(ref.get("kind"), str)
                or not isinstance(ref.get("id"), str)):
            raise Refused(400, "INVALID_REQUEST_FORMAT")
        if ref["kind"] not in KINDS:
            raise Refused(400, "CODING_MCP_SERVER_KIND_INVALID", kind=ref["kind"])
        known = (mcp_servers.get(storage, account_id, ref["id"]) if ref["kind"] == "local"
                 else connectors.mcp_row(storage, account_id, ref["id"]))
        if known is None:
            raise Refused(404, "CODING_MCP_SERVER_NOT_FOUND", id=ref["id"])
        entry = {"kind": ref["kind"], "id": ref["id"]}
        if entry not in out:
            out.append(entry)
    return out


def save(storage, account_id: str, scope: str, item_id: str, body) -> dict:
    """PUT /coding-preferences/{scope}/{id} {level, mcpServers?}: mcpServers absent keeps the servers already allowed."""
    scope = _scope(scope)
    if not isinstance(body, dict) or not isinstance(body.get("level"), str):
        raise Refused(400, "INVALID_REQUEST_FORMAT")
    if body["level"] not in LEVELS:
        raise Refused(400, "CODING_PREFERENCE_LEVEL_INVALID", level=body["level"])
    name = _target_name(storage, account_id, scope, item_id, required=True)
    old = _row(storage, account_id, scope, item_id)
    servers = (old or {}).get("mcpServers") or [] if body.get("mcpServers") is None else _servers(storage, account_id, body["mcpServers"])
    stamp = common.now_iso()
    row = {"scope": scope_key(scope, item_id), "level": body["level"], "setBy": account_id, "setAt": stamp,
           "mcpServers": servers, "updatedAt": stamp}
    storage.put_item(account_id, TABLE, row)
    return preference_of(storage, account_id, row, name, named=False)


def clear(storage, account_id: str, scope: str, item_id: str) -> None:
    """DELETE /coding-preferences/{scope}/{id} -> 204."""
    scope = _scope(scope)
    if _row(storage, account_id, scope, item_id) is None:
        raise Refused(404, "CODING_PREFERENCE_NOT_FOUND", scope=scope)
    forget(storage, account_id, scope, item_id)


def forget(storage, account_id: str, scope: str, item_id: str) -> None:
    """The chat, project or agent itself was deleted: its preference goes too."""
    if _row(storage, account_id, scope, item_id) is not None:
        storage.delete_item(account_id, TABLE, {"scope": scope_key(scope, item_id)})
        common.tombstone(storage, account_id, TABLE, scope_key(scope, item_id))


def forget_server(storage, account_id: str, ref: dict) -> None:
    """A removed server leaves every preference that allowed it."""
    for row in storage.query(account_id, TABLE):
        servers = row.get("mcpServers") or []
        kept = [s for s in servers if not (s.get("kind") == ref["kind"] and s.get("id") == ref["id"])]
        if len(kept) != len(servers):
            storage.put_item(account_id, TABLE, {**row, "mcpServers": kept, "updatedAt": common.now_iso()})


def resolve(storage, account_id: str, conversation_id: Optional[str], agent_id: Optional[str], test_run: bool) -> dict:
    """The level a run's Coding agent steps start from (ResolvedCodingPreference): a chat's wins over
    its project's; a Try it run (no chat) uses the agent's; nothing saved is source "none"."""
    from items import conversations

    if test_run or not conversation_id:
        agent = _row(storage, account_id, "agent", agent_id) if agent_id else None
        return {"level": (agent or {}).get("level"), "source": "agent" if agent else "none", "conversationId": None,
                "projectId": None, "agentId": agent_id,
                "mcpServers": _allowed(storage, account_id, (agent or {}).get("mcpServers") or [])}
    project_id = (conversations.get(storage, account_id, conversation_id) or {}).get("projectId")
    chat = _row(storage, account_id, "chat", conversation_id)
    project = _row(storage, account_id, "project", project_id) if chat is None and project_id else None
    picked = chat or project
    return {"level": (picked or {}).get("level"), "source": "chat" if chat else "project" if project else "none",
            "conversationId": conversation_id, "projectId": project_id, "agentId": agent_id,
            "mcpServers": _allowed(storage, account_id, (picked or {}).get("mcpServers") or [])}


def _allowed(storage, account_id: str, refs: list[dict]) -> list[dict]:
    """The servers as a job carries them: a connector by id and name, a Mac-run server with how to start it."""
    from items import connectors, mcp_servers

    out = []
    for ref in refs:
        if ref.get("kind") == "connector":
            row = connectors.mcp_row(storage, account_id, ref.get("id"))
            if row is not None:
                out.append({"kind": "connector", "id": row["name"], "name": row.get("label") or row["name"]})
        elif ref.get("kind") == "local":
            server = mcp_servers.get(storage, account_id, ref.get("id"))
            if server is not None:
                out.append({"kind": "local", "id": server["serverId"], "name": server.get("name"),
                            "command": server.get("command"), "args": list(server.get("args") or []),
                            "secretNames": list(server.get("secretNames") or [])})
    return out
