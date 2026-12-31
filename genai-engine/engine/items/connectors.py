"""Connectors (ConnectorsService) and the names of the keys they use.

A connector has no table of its own: it groups CustomerTools rows, as the
proxy does. An MCP server is one row (provider `mcp`, the approved tools
pinned in `discoveredTools`); an OpenAPI spec is one row per imported
operation (provider `http`, origin `openapi`, grouped by `originRef`); a
Mac-run server (mcp_servers.py) is listed as kind `local`. The running engine
reads the same rows (storage.tool_records). Rows are active at once: This Mac
has no Tools page to turn drafts on.

Key values never come here (I-9 rule 3): Electron's vault holds them. The
engine keeps only which keys exist (CustomerToolCredentials rows: toolType,
authType, connectedAt, settings) and refuses a body that carries a value.
Discovery of an MCP server and the preview of an OpenAPI spec reach the
network, so they are the app's, not the sandboxed engine's.
"""
import hashlib
import json
import re
from typing import Optional

from items import common, mcp_servers
from items.common import Refused
from items.secret_shapes import PLACEHOLDER_EXAMPLE, holds_plain_secret

TABLE = "CustomerTools"
CREDENTIALS = "CustomerToolCredentials"
CONNECTOR_NAME = re.compile(r"^[a-z][a-z0-9_]{2,63}$")
MAX_LABEL = 64
MAX_TOOLS = 500
MAX_IMPORTED_OPERATIONS = 20
MAX_TOOL_DESCRIPTION = 4_000
AUTH_TYPE = "api_key"


def short_label(label: str) -> str:
    """ConnectorsService.shortLabel: the label cut to what a local MCP server's name may have. One stored before the limit is read as it is."""
    return label.strip()[:MAX_LABEL].strip()


def label_for(ref: str) -> str:
    """ConnectorsService.labelFor: the URL's host, for a label a person reads."""
    trimmed = ref.strip()
    after = trimmed.split("://", 1)[1] if "://" in trimmed else trimmed
    authority = after.split("/")[0]
    host = authority[authority.find("@") + 1:].split(":")[0]
    return host[4:] if host.startswith("www.") else host


def slug_for(ref: str) -> str:
    """ConnectorsService.slugFor: a readable slug of the URL plus a short digest of all of it."""
    trimmed = ref.strip()
    without = trimmed.split("://", 1)[1] if "://" in trimmed else trimmed
    readable = re.sub(r"[^a-z0-9]+", "-", without.lower()).strip("-")[:48].strip("-")
    digest = hashlib.sha256(trimmed.encode("utf-8")).digest()[:4].hex()
    return f"{readable}-{digest}" if readable else f"spec-{digest}"


def connector_name_from(label: str, server_url: str) -> str:
    """ConnectorsService.toolNameFrom: a model-facing name from the label, else the host, else a generic one."""
    for candidate in (label, label_for(server_url), "mcp server"):
        cleaned = re.sub(r"[^a-z0-9]+", "_", candidate.lower()).strip("_")
        prefixed = cleaned if re.match(r"^[a-z]", cleaned) else f"mcp_{cleaned}"
        name = prefixed.strip("_")[:64]
        if CONNECTOR_NAME.match(name):
            return name
    return "mcp_server"


def _rows(storage, account_id: str) -> list[dict]:
    return storage.query(account_id, TABLE)


def mcp_row(storage, account_id: str, connector_id: Optional[str]) -> Optional[dict]:
    row = storage.get_item(account_id, TABLE, {"toolId": connector_id}) if connector_id else None
    return row if row is not None and (row.get("provider") or "").lower() == "mcp" else None


def _spec_groups(rows: list[dict]) -> dict[str, list[dict]]:
    groups: dict[str, list[dict]] = {}
    for row in rows:
        if row.get("origin") == "openapi" and row.get("originRef"):
            groups.setdefault(slug_for(row["originRef"]), []).append(row)
    return groups


def _ref_of(storage, account_id: str, connector_id: str) -> Optional[str]:
    """The address a connector id already names, or None when the id is free."""
    row = mcp_row(storage, account_id, connector_id)
    if row is not None:
        return row.get("originRef") or ""
    group = _spec_groups(_rows(storage, account_id)).get(connector_id)
    if group:
        return group[0]["originRef"]
    taken = storage.get_item(account_id, TABLE, {"toolId": connector_id})
    return "" if taken is not None else None


def available_id(storage, account_id: str, derived: str, ref: str, separator: str) -> Optional[str]:
    """ConnectorsService.availableName: the derived id, or its first free variant; the same address keeps its id."""
    def free(candidate):
        taken = _ref_of(storage, account_id, candidate)
        return taken is None or taken.strip() == ref.strip()

    if free(derived):
        return derived
    for suffix in range(2, 100):
        candidate = f"{derived[:60]}{separator}{suffix}"
        if separator == "_" and not CONNECTOR_NAME.match(candidate):
            continue
        if free(candidate):
            return candidate
    return None


def _key_names(storage, account_id: str) -> set[str]:
    return {r["toolType"] for r in storage.query(account_id, CREDENTIALS)}


def _here(device: Optional[dict], holds: bool) -> list[dict]:
    return [{"id": device["id"], "name": device.get("name") or ""}] if device and device.get("id") and holds else []


def _manifest(row: dict) -> list:
    tools = common.json_or_none(row.get("discoveredTools"))
    return tools if isinstance(tools, list) else []


# Whether the cloud holds the connector's key, as the last synced settings snapshot said (hosts/mac/sync/settings.py).
CLOUD_KEY = "syncCloudKey"


def _mcp_connector(row: dict, macs: list) -> dict:
    return {"id": row["name"], "kind": "mcp", "label": row.get("label") or row["name"], "ref": row.get("originRef") or "",
            "toolCount": len(_manifest(row)), "credentialRef": row.get("credentialRef") or "",
            "connectedAt": row.get("createdAt") or "", "local": None, "cloud": row.get(CLOUD_KEY) is True, "macs": macs}


def _spec_connector(connector_id: str, group: list[dict], macs: list) -> dict:
    ref = group[0]["originRef"]
    return {"id": connector_id, "kind": "openapi", "label": label_for(ref) or ref, "ref": ref, "toolCount": len(group),
            "credentialRef": next((r.get("credentialRef") for r in group if r.get("credentialRef")), ""),
            "connectedAt": min(r.get("createdAt") or "" for r in group), "local": None,
            "cloud": any(r.get(CLOUD_KEY) is True for r in group), "macs": macs}


def _local_connector(server: dict, device: Optional[dict]) -> dict:
    listed = mcp_servers.server_of(server)
    others = [m for m in listed["macs"] if not device or m.get("id") != device.get("id")]
    return {"id": listed["id"], "kind": "local", "label": listed["name"],
            "ref": " ".join([listed["command"], *listed["args"]]), "toolCount": len(listed["tools"]),
            "credentialRef": "", "connectedAt": listed["createdAt"], "local": listed, "cloud": False,
            "macs": others + _here(device, not listed["secretNames"])}


def listing(storage, account_id: str, device: Optional[dict] = None) -> dict:
    """GET /connectors: MCP servers, OpenAPI specs and Mac-run servers by label."""
    rows = _rows(storage, account_id)
    keys = _key_names(storage, account_id)

    def holds(ref):
        return not ref or ref in keys

    out = [_mcp_connector(r, _here(device, holds(r.get("credentialRef") or ""))) for r in rows
           if (r.get("provider") or "").lower() == "mcp"]
    for connector_id, group in _spec_groups(rows).items():
        spec = _spec_connector(connector_id, group, [])
        spec["macs"] = _here(device, holds(spec["credentialRef"]))
        out.append(spec)
    out += [_local_connector(s, device) for s in mcp_servers.rows(storage, account_id)]
    return {"connectors": sorted(out, key=lambda c: (c["label"].lower(), c["id"]))}


def delete(storage, account_id: str, connector_id: str) -> dict:
    """DELETE /connectors/{id}: its rows go (a Mac-run server with its definition); {id, removed, rowsDeleted}."""
    from items import coding_preferences

    row = mcp_row(storage, account_id, connector_id)
    if row is not None:
        storage.delete_item(account_id, TABLE, {"toolId": connector_id})
        common.tombstone(storage, account_id, TABLE, connector_id, last=row.get("updatedAt"))
        coding_preferences.forget_server(storage, account_id, {"kind": "connector", "id": connector_id})
        return {"id": connector_id, "removed": len(_manifest(row)), "rowsDeleted": 1}
    group = _spec_groups(_rows(storage, account_id)).get(connector_id)
    if group:
        for tool in group:
            storage.delete_item(account_id, TABLE, {"toolId": tool["toolId"]})
        # One tombstone for the spec, under the id sync names it by (its slug), not one per operation.
        common.tombstone(storage, account_id, TABLE, connector_id, last=max(tool.get("updatedAt") or "" for tool in group))
        coding_preferences.forget_server(storage, account_id, {"kind": "connector", "id": connector_id})
        return {"id": connector_id, "removed": len(group), "rowsDeleted": len(group)}
    server = mcp_servers.get(storage, account_id, connector_id)
    if server is not None:
        mcp_servers.delete(storage, account_id, connector_id)
        return {"id": connector_id, "removed": len(server.get("tools") or []), "rowsDeleted": 1}
    raise Refused(404, "CONNECTOR_NOT_FOUND", id=connector_id)


def _string_map(value) -> Optional[dict]:
    if value is None:
        return {}
    if not isinstance(value, dict) or not all(isinstance(v, str) for v in value.values()):
        return None
    return value


def key_name(value) -> str:
    """The name a connector gives its key, or a key is kept under; "" without one. One with U+0085 in it is
    refused, as in the cloud: strip() takes that off an end and the app's half doesn't, so the key would be
    kept under another name than the connector asks for. tests/fixtures/key_names.json has the cases."""
    name = value if isinstance(value, str) else ""
    if "\x85" in name:
        raise Refused(400, "KEY_NAME_INVALID")
    return name.strip()


def _require_no_plain_key(headers: dict) -> None:
    for name, value in headers.items():
        if holds_plain_secret(name, value):
            raise Refused(400, "CONNECTOR_HEADER_PLAIN_TEXT_KEY", header=name, credentialExample=PLACEHOLDER_EXAMPLE)


def _check_server_url(url: str) -> None:
    """The proxy's https-only rule for a connector's address (safe_client)."""
    scheme, sep, rest = url.partition("://")
    if not sep:
        raise Refused(400, "UNSAFE_REQUEST_NO_SCHEME")
    if scheme.lower() != "https":
        raise Refused(400, "UNSAFE_REQUEST_NOT_HTTPS", scheme=scheme.lower())
    if not label_for(url):
        raise Refused(400, "UNSAFE_REQUEST_URL_NO_HOST")


def _approved(value) -> list[dict]:
    if not isinstance(value, list):
        raise Refused(400, "INVALID_REQUEST_FORMAT")
    tools = []
    for tool in value:
        name = tool.get("name") if isinstance(tool, dict) else None
        if not isinstance(name, str) or not name.strip():
            raise Refused(400, "INVALID_REQUEST_FORMAT")
        schema = tool.get("inputSchema")
        description = tool.get("description")
        tools.append({"name": name.strip(),
                      "description": description[:MAX_TOOL_DESCRIPTION] if isinstance(description, str) else "",
                      **({"inputSchema": schema} if isinstance(schema, dict) else {})})
    return tools


def _tool_record(row: dict) -> dict:
    """A CustomerTools row as the proxy serializes CustomerTool."""
    fields = ("name", "description", "parameters", "provider", "request", "credentialRef", "responseTransform", "status",
              "version", "origin", "originRef", "lastDryRunAt", "discoveredTools", "label", "createdAt", "updatedAt")
    return {k: row.get(k) for k in fields if k in row}


def _time_for(storage, account_id: str, connector_id: str) -> str:
    """When a connector saved now was changed: later than the deletion of one with its name, which the cloud
    may still have, since the deletion doesn't go up any more."""
    deleted = storage.get_item(account_id, common.TOMBSTONES, {"tombstoneKey": f"{TABLE}#{connector_id}"})
    return common.later_than((deleted or {}).get("updatedAt"))


def connect_mcp(storage, account_id: str, body, device: Optional[dict] = None) -> dict:
    """POST /connectors/mcp/connect {serverUrl, tools, label?, name?, credentialRef?, headers?}: the approved tools
    pinned on one row. Discovery happened before, in the app."""
    if not isinstance(body, dict):
        raise Refused(400, "INVALID_REQUEST_FORMAT")
    server_url = body["serverUrl"].strip() if isinstance(body.get("serverUrl"), str) else ""
    if not server_url:
        raise Refused(400, "CONNECTOR_MCP_CONNECT_URL_MISSING")
    headers = _string_map(body.get("headers"))
    if headers is None:
        raise Refused(400, "INVALID_REQUEST_FORMAT")
    _require_no_plain_key(headers)
    tools = _approved(body.get("tools") if body.get("tools") is not None else [])
    if not tools:
        raise Refused(400, "CONNECTOR_MCP_NO_TOOLS_APPROVED")
    if len(tools) > MAX_TOOLS:
        raise Refused(400, "INVALID_REQUEST_FORMAT")
    _check_server_url(server_url)
    label = (body["label"].strip() if isinstance(body.get("label"), str) else "") or label_for(server_url)
    explicit = body["name"].strip() if isinstance(body.get("name"), str) else ""
    if explicit and not CONNECTOR_NAME.match(explicit):
        raise Refused(400, "INVALID_REQUEST_FORMAT")
    connector_id = explicit or available_id(storage, account_id, connector_name_from(label, server_url), server_url, "_")
    if not connector_id:
        raise Refused(400, "CONNECTOR_NAME_TAKEN", name=connector_name_from(label, server_url))
    # The id is derived from the whole label, so one longer than the limit keeps the id it has.
    label = short_label(label)
    credential_ref = key_name(body.get("credentialRef"))
    stamp = _time_for(storage, account_id, connector_id)
    old = storage.get_item(account_id, TABLE, {"toolId": connector_id})
    count = len(tools)
    row = {"toolId": connector_id, "name": connector_id,
           "description": f"The {label} tools, from the MCP server at {label_for(server_url) or server_url} "
                          f"({count} approved {'tool' if count == 1 else 'tools'}).",
           "parameters": "", "provider": "mcp",
           "request": json.dumps({"url": server_url, **({"headers": headers} if headers else {})}, separators=(",", ":")),
           "credentialRef": credential_ref, "responseTransform": "", "status": "active",
           "version": int((old or {}).get("version") or 0) + 1, "origin": "manual", "originRef": server_url,
           "lastDryRunAt": "", "discoveredTools": json.dumps(tools, separators=(",", ":")), "label": label,
           "createdAt": (old or {}).get("createdAt") or stamp, "updatedAt": stamp}
    storage.put_item(account_id, TABLE, row)
    common.forget_tombstone(storage, account_id, TABLE, connector_id)
    keys = _key_names(storage, account_id)
    return {"connector": _mcp_connector(row, _here(device, not credential_ref or credential_ref in keys)),
            "tool": _tool_record(row)}


def _json_text(value) -> str:
    if isinstance(value, str):
        return value
    return "" if value is None else json.dumps(value, separators=(",", ":"))


def import_openapi(storage, account_id: str, body, device: Optional[dict] = None) -> dict:
    """POST /connectors/openapi/import {specUrl, credentialRef?, operations}: the ticked operations of a
    preview, checked as the proxy checks them, all or none, one row each."""
    from graph import customer_tools

    if not isinstance(body, dict) or (body.get("operations") is not None and not isinstance(body["operations"], list)):
        raise Refused(400, "INVALID_REQUEST_FORMAT")
    operations = [op for op in body.get("operations") or []]
    if not all(isinstance(op, dict) and isinstance(op.get("name"), str) for op in operations):
        raise Refused(400, "INVALID_REQUEST_FORMAT")
    ref = body["specUrl"].strip() if isinstance(body.get("specUrl"), str) else ""
    if not ref:
        raise Refused(400, "CONNECTOR_IMPORT_SPEC_URL_MISSING")
    if not operations:
        raise Refused(400, "CONNECTOR_IMPORT_NOTHING_SELECTED")
    if len(operations) > MAX_IMPORTED_OPERATIONS:
        raise Refused(400, "CONNECTOR_IMPORT_TOO_MANY_OPERATIONS", count=len(operations), max=MAX_IMPORTED_OPERATIONS)
    names = [op["name"].strip() for op in operations]
    duplicates = sorted({n for n in names if names.count(n) > 1})
    if duplicates:
        raise Refused(400, "CONNECTOR_IMPORT_DUPLICATE_NAMES", names=", ".join(duplicates))
    credential_ref = key_name(body.get("credentialRef"))
    rows, failures = [], []
    for op in operations:
        row = {"toolId": op["name"].strip(), "name": op["name"].strip(),
               "description": (op.get("description") or "").strip() if isinstance(op.get("description"), str) else "",
               "parameters": _json_text(op.get("parameters")), "provider": "http", "request": _json_text(op.get("request")),
               "credentialRef": credential_ref, "responseTransform": _json_text(op.get("responseTransform")),
               "status": "active", "version": 1, "origin": "openapi", "originRef": ref, "lastDryRunAt": "",
               "discoveredTools": ""}
        if not customer_tools.build_tools(row):
            failures.append(op["name"].strip())
        rows.append(row)
    if failures:
        raise Refused(400, "CONNECTOR_IMPORT_OPERATION_INVALID" if len(rows) == 1 else "CONNECTOR_IMPORT_OPERATIONS_INVALID",
                      failed=len(failures), total=len(rows), failures=" ".join(failures))
    connector_id = available_id(storage, account_id, slug_for(ref), ref, "-")
    if not connector_id:
        raise Refused(400, "CONNECTOR_NAME_TAKEN", name=slug_for(ref))
    stamp = _time_for(storage, account_id, connector_id)
    rows = [{**row, "createdAt": stamp, "updatedAt": stamp} for row in rows]
    for row in rows:
        storage.put_item(account_id, TABLE, row)
        common.forget_tombstone(storage, account_id, TABLE, row["toolId"])
    common.forget_tombstone(storage, account_id, TABLE, connector_id)
    keys = _key_names(storage, account_id)
    connector = _spec_connector(slug_for(ref), rows, _here(device, not credential_ref or credential_ref in keys))
    return {"connector": {**connector, "id": connector_id}, "tools": [_tool_record(r) for r in rows]}


def tools(storage, account_id: str) -> dict:
    """GET /tools: the partition's tool rows."""
    return {"tools": [_tool_record(r) for r in sorted(_rows(storage, account_id), key=lambda r: r["name"])]}


def _status(row: dict) -> dict:
    return {"toolType": row["toolType"], "authType": row.get("authType") or AUTH_TYPE, "connected": True,
            "connectedAt": row.get("connectedAt"), "settings": row.get("settings")}


def credentials(storage, account_id: str) -> dict:
    """GET /tool-credentials: which keys this partition keeps, by name; never a value."""
    rows = sorted(storage.query(account_id, CREDENTIALS), key=lambda r: r["toolType"])
    return {"toolCredentialStatuses": [_status(r) for r in rows]}


def store_credential(storage, account_id: str, body) -> dict:
    """POST /tool-credentials {toolType, authType?, settings?}: records that the app's vault holds the
    key named toolType. A body with a value in `credentials`, or sealed, is refused unread."""
    if not isinstance(body, dict):
        raise Refused(400, "INVALID_REQUEST_FORMAT")
    if body.get("sealed") is not None or body.get("credentials"):
        raise Refused(400, "INVALID_REQUEST")
    tool_type = key_name(body.get("toolType"))
    if not tool_type:
        raise common.missing("toolType")
    settings = _string_map(body.get("settings"))
    if settings is None:
        raise Refused(400, "INVALID_REQUEST_FORMAT")
    stamp = common.now_iso()
    row = {"toolType": tool_type, "authType": body["authType"] if isinstance(body.get("authType"), str) and body["authType"]
           else AUTH_TYPE, "connectedAt": stamp, "settings": settings or None, "updatedAt": stamp}
    storage.put_item(account_id, CREDENTIALS, row)
    common.forget_tombstone(storage, account_id, CREDENTIALS, tool_type)
    return {"toolCredentialStatus": _status(row)}


def delete_credential(storage, account_id: str, tool_type: str) -> None:
    """DELETE /tool-credentials/{toolType} -> 204: the name goes; the app removes the value from its vault."""
    if storage.get_item(account_id, CREDENTIALS, {"toolType": tool_type}) is not None:
        storage.delete_item(account_id, CREDENTIALS, {"toolType": tool_type})
        common.tombstone(storage, account_id, CREDENTIALS, tool_type)
