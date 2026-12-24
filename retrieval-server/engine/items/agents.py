"""Agents (GraphService, AgentVersionAdapter, AgentTestRunRepository): an
agent is a CustomerGraphs row keyed by graphId in its owner's partition with
its steps embedded as `nodes` (the rows the engine's graph loader reads), in
the proxy's attributes. System agents are rows of partition `System` seeded
from the bundled reference data; every partition reads them, none edits them,
and forking one makes an editable copy.

Every write to an agent commits a version (items.versions); the versioning
routes edit agents through `AgentsAdapter`.
"""
import json
import logging
import re
import threading
import uuid
from typing import Optional

from items import common
from items.common import Refused

logger = logging.getLogger(__name__)

TABLE = "CustomerGraphs"
USAGE_TABLE = "CustomerAgentUsage"
TEST_RUNS_TABLE = "AgentTestRuns"
SYSTEM = "System"
VERSIONED_TYPE = "agents"
END = "__end__"
DEFAULT_MAX_ITERATIONS = 10
INPUT_NAME_MAX = 40

GENERATION = "GENERATION"
TOOL_EXECUTOR = "TOOL_EXECUTOR"
PARALLEL = "PARALLEL"
FOR_EACH = "FOR_EACH"
LOOP = "LOOP"
APPROVAL = "APPROVAL"

CONVERSATION = "CONVERSATION"
CODE = "CODE"
CATEGORIES = ("CONVERSATION", "CODE", "MEMORY", "TITLE_CREATOR", "INSTRUCTIONS")
_REQUEST_TYPE_CATEGORIES = {"CONVERSATION_TITLE": "TITLE_CREATOR", "NOTE_TITLE": "TITLE_CREATOR",
                            "MEMORY_EXTRACTION": "MEMORY", "INSTRUCTION_PERSONA": "INSTRUCTIONS"}

CREATED = "CREATED"
COMMITTED = "COMMITTED"
FORKED = "FORKED"
IMPORTED = "IMPORTED"
SYSTEM_REASON = "SYSTEM"

_TEMP_ID = re.compile(r"^[A-Za-z0-9_-]+$")
_GRAPH_ID = re.compile(r"^[A-Za-z0-9_:-]{1,64}$")
_RUN_ID = re.compile(r"^[0-9TZ:.\-]{10,40}#[A-Za-z0-9_-]{1,120}$")
_WHITESPACE = re.compile(r"\s+")
_LOCK = threading.RLock()


# --- ids, categories, names ---------------------------------------------------

def new_node_id() -> str:
    return "NOD" + uuid.uuid4().hex[:12].upper()


def new_graph_id() -> str:
    # A bare UUIDv4: the Mac's id until sync maps it (design rule 33); the proxy's own ids are GRP + hex.
    return str(uuid.uuid4())


def seeded_id(prefix: str, kind: str, map_key: str) -> str:
    """RequestAgentSeeder.seededId: a stable id from a name (Java's UUID.nameUUIDFromBytes, an MD5 UUID)."""
    import hashlib

    digest = bytearray(hashlib.md5(f"request-agent-seed:{kind}:{map_key}".encode()).digest())
    digest[6] = (digest[6] & 0x0F) | 0x30
    digest[8] = (digest[8] & 0x3F) | 0x80
    return prefix + digest.hex()[:12].upper()


def _kinds() -> dict:
    from graph import node_types

    return node_types.NODE_KINDS


def is_coding(node_type) -> bool:
    from graph import node_types

    return _kinds().get(node_type) == node_types.CODING


def has_coding_step(node_types) -> bool:
    return any(is_coding(t) for t in node_types)


def category_of(node_types, stored: str) -> str:
    """AgentCategory.of: CODE whenever a step is a Coding agent step, else the stored one, never CODE."""
    if has_coding_step(node_types):
        return CODE
    return CONVERSATION if stored == CODE else stored


def parse_category(value: str) -> str:
    """AgentCategory.parse: one of CATEGORIES exactly."""
    if value in CATEGORIES:
        return value
    raise Refused(400, "AGENT_CATEGORY_INVALID", allowed="|".join(CATEGORIES))


def category_for_request_type(request_type: str) -> Optional[str]:
    return _REQUEST_TYPE_CATEGORIES.get(request_type)


def reads_request_variables(category) -> bool:
    """An agent that runs for a request type reads that request's variables, which no step writes."""
    return category is not None and category not in (CONVERSATION, CODE)


def normalize_input_name(raw) -> Optional[str]:
    """AgentInputName.normalize: one line of single spaces, at most 40 characters; None when nothing is left."""
    if raw is None:
        return None
    text = _WHITESPACE.sub(" ", raw.strip())[:INPUT_NAME_MAX].rstrip()
    return text or None


# --- AgentNodeIdRemap ---------------------------------------------------------

def _object(text) -> Optional[dict]:
    try:
        value = json.loads(text) if isinstance(text, str) else None
    except ValueError:
        return None
    return value if isinstance(value, dict) else None


def _dump(value) -> str:
    return json.dumps(value, separators=(",", ":"), ensure_ascii=False)


def remap_edges(edges: str, id_map: dict) -> str:
    """The edges with each id `id_map` names swapped in an edge's from and to and a
    conditional edge's from and route targets; labels and keys stay as written."""
    if not id_map:
        return edges
    obj = _object(edges)
    if obj is None:
        return edges

    def swap(value):
        return id_map.get(value, value) if isinstance(value, str) else value

    out = dict(obj)
    if isinstance(obj.get("edges"), list):
        out["edges"] = [{**e, **({"from": swap(e["from"])} if "from" in e else {}),
                         **({"to": swap(e["to"])} if "to" in e else {})} if isinstance(e, dict) else e
                        for e in obj["edges"]]
    if isinstance(obj.get("conditional_edges"), list):
        def conditional(e):
            if not isinstance(e, dict):
                return e
            c = {**e, **({"from": swap(e["from"])} if "from" in e else {})}
            if isinstance(e.get("routes"), dict):
                c["routes"] = {k: swap(v) for k, v in e["routes"].items()}
            return c
        out["conditional_edges"] = [conditional(e) for e in obj["conditional_edges"]]
    return edges if out == obj else _dump(out)


def remap_layout(layout: str, id_map: dict) -> str:
    """The layout with each id `id_map` names swapped among its `positions` keys."""
    if not id_map:
        return layout
    obj = _object(layout)
    positions = obj.get("positions") if obj is not None else None
    if not isinstance(positions, dict) or not any(k in id_map for k in positions):
        return layout
    return _dump({**obj, "positions": {id_map.get(k, k): v for k, v in positions.items()}})


def remap_config(node_type: str, config: str, id_map: dict) -> str:
    """A step's config with each id `id_map` names swapped where it lists steps: a
    Parallel step's branches, a For each or Loop step's steps, an Approval step's
    show and send_back."""
    if node_type not in (PARALLEL, FOR_EACH, LOOP, APPROVAL) or not id_map:
        return config
    obj = _object(config)
    if obj is None:
        return config

    def swap(value):
        return id_map.get(value, value) if isinstance(value, str) else value

    if node_type == APPROVAL:
        return _dump({k: swap(v) if k in ("show", "send_back") else v for k, v in obj.items()})
    if node_type in (FOR_EACH, LOOP):
        if not isinstance(obj.get("steps"), list):
            return config
        return _dump({**obj, "steps": [swap(s) for s in obj["steps"]]})
    if not isinstance(obj.get("branches"), list):
        return config
    return _dump({**obj, "branches": [[swap(s) for s in b] if isinstance(b, list) else b for b in obj["branches"]]})


# --- request bodies (kotlinx decoding: a field of the wrong type is a bad request) --

def _bad() -> Refused:
    return Refused(400, "INVALID_REQUEST_FORMAT")


def _field(body: dict, name: str, kind, *, required=False, default=None):
    if name not in body or body[name] is None:
        if required:
            raise _bad()
        return default
    value = body[name]
    if kind is int:
        if isinstance(value, bool) or not isinstance(value, int):
            if isinstance(value, float) and value.is_integer():
                return int(value)
            raise _bad()
        return value
    if not isinstance(value, kind):
        raise _bad()
    return value


def _node_of(value, *, id_field: str) -> dict:
    if not isinstance(value, dict):
        raise _bad()
    return {id_field: _field(value, id_field, str, required=True), "nodeType": _field(value, "nodeType", str, required=True),
            "name": _field(value, "name", str, required=True), "config": _field(value, "config", str, default="{}")}


def decode_editor_graph(value) -> dict:
    """An EditorGraph from JSON: {name, category, maxIterations, inputName, entryPoint, edges, nodes, layout}."""
    if not isinstance(value, dict):
        raise _bad()
    nodes = _field(value, "nodes", list, required=True)
    return {"name": _field(value, "name", str, required=True), "category": _field(value, "category", str),
            "maxIterations": _field(value, "maxIterations", int, default=DEFAULT_MAX_ITERATIONS),
            "inputName": _field(value, "inputName", str), "entryPoint": _field(value, "entryPoint", str, required=True),
            "edges": _field(value, "edges", str, required=True),
            "nodes": [_node_of(n, id_field="nodeId") for n in nodes], "layout": _field(value, "layout", str)}


def decode_create(body) -> dict:
    """A CreateGraphAgentRequest."""
    if not isinstance(body, dict):
        raise _bad()
    nodes = _field(body, "nodes", list, required=True)
    return {"name": _field(body, "name", str, required=True),
            "maxIterations": _field(body, "maxIterations", int, default=DEFAULT_MAX_ITERATIONS),
            "entryPoint": _field(body, "entryPoint", str, required=True), "edges": _field(body, "edges", str, required=True),
            "layout": _field(body, "layout", str), "inputName": _field(body, "inputName", str),
            "isDefault": _field(body, "isDefault", bool, default=False), "category": _field(body, "category", str),
            "nodes": [_node_of(n, id_field="tempId") for n in nodes]}


def decode_update(body) -> dict:
    """An UpdateAgentRequest: every field optional."""
    if not isinstance(body, dict):
        raise _bad()

    def strings(name):
        value = _field(body, name, list)
        if value is not None and not all(isinstance(v, str) for v in value):
            raise _bad()
        return value

    def patch(value):
        if not isinstance(value, dict):
            raise _bad()
        return {"nodeId": _field(value, "nodeId", str, required=True), "name": _field(value, "name", str),
                "config": _field(value, "config", str)}

    patches = _field(body, "nodes", list)
    added = _field(body, "addNodes", list)
    return {"name": _field(body, "name", str), "isDefault": _field(body, "isDefault", bool),
            "maxIterations": _field(body, "maxIterations", int), "entryPoint": _field(body, "entryPoint", str),
            "edges": _field(body, "edges", str), "nodes": [patch(p) for p in patches] if patches is not None else None,
            "addNodes": [_node_of(n, id_field="tempId") for n in added] if added is not None else None,
            "removeNodeIds": strings("removeNodeIds"), "layout": _field(body, "layout", str),
            "inputName": _field(body, "inputName", str), "category": _field(body, "category", str)}


def validate_temp_ids(nodes: list[dict]) -> None:
    """GraphService.validateTempIds over NewAgentNode dicts {tempId, nodeType, name}."""
    kinds = _kinds()
    seen = set()
    for n in nodes:
        temp = n["tempId"]
        if not _TEMP_ID.match(temp):
            raise Refused(400, "AGENT_TEMP_ID_INVALID", tempId=temp)
        if temp == END:
            raise Refused(400, "AGENT_TEMP_ID_RESERVED")
        if temp in seen:
            raise Refused(400, "AGENT_TEMP_ID_DUPLICATE", tempId=temp)
        seen.add(temp)
        if not (n.get("nodeType") or "").strip():
            raise Refused(400, "AGENT_NODE_TYPE_MISSING", tempId=temp)
        if n["nodeType"] not in kinds:
            raise Refused(400, "AGENT_NODE_TYPE_UNKNOWN", node=temp, nodeType=n["nodeType"], allowed=", ".join(kinds))
        if not (n.get("name") or "").strip():
            raise Refused(400, "AGENT_NODE_NAME_MISSING", tempId=temp)


# --- rows -----------------------------------------------------------------------

def _live(row: Optional[dict]) -> Optional[dict]:
    return row if row is not None and not row.get("deletedAt") else None


def find(storage, account_id: str, graph_id: str) -> Optional[dict]:
    """The agent's row in the partition, else a System one; None when neither has it."""
    if not graph_id:
        return None
    for owner in dict.fromkeys((account_id, SYSTEM)):
        row = _live(storage.get_item(owner, TABLE, {"graphId": graph_id}))
        if row is not None:
            return row
    return None


def _owner(row: dict) -> str:
    return row.get("customerId") or ""


def _nodes_of(row: dict) -> list[dict]:
    by_id = {n.get("nodeId"): n for n in row.get("nodes") or [] if isinstance(n, dict)}
    return [by_id[i] for i in row.get("nodeIds") or [] if i in by_id]


def snapshot_of(row: dict) -> dict:
    """The agent as the editor holds it (EditorGraph), as published."""
    return {"name": row.get("name") or "", "category": row.get("category"),
            "maxIterations": int(row.get("maxIterations") or DEFAULT_MAX_ITERATIONS), "inputName": row.get("inputName"),
            "entryPoint": row.get("entryPoint") or "", "edges": row.get("edges") or "{}",
            "nodes": [{"nodeId": n.get("nodeId") or "", "nodeType": n.get("nodeType") or "", "name": n.get("name") or "",
                       "config": n.get("config") or "{}"} for n in _nodes_of(row)],
            "layout": row.get("layout")}


def _version(row: Optional[dict]) -> int:
    return int((row or {}).get("latestVersion") or 1)


def _instruction_row(storage, account_id: str, instruction_id: str, version) -> Optional[dict]:
    """An instruction version the partition or System has (Instructions rows "{id}#{version:010d}")."""
    for owner in dict.fromkeys((account_id, SYSTEM)):
        if version is None:
            rows = storage.query(owner, "Instructions", prefix=f"{instruction_id}#", newest_first=True, limit=1)
            row = rows[0] if rows else None
        else:
            row = storage.get_item(owner, "Instructions", {"instructionKey": f"{instruction_id}#{int(version):010d}"})
        if row is not None and not row.get("deletedAt"):
            return row
    return None


def _instruction_ref(config: str) -> Optional[tuple]:
    obj = _object(config)
    if obj is None or not isinstance(obj.get("instruction_id"), str):
        return None
    pinned = obj.get("instruction_version")
    return obj["instruction_id"], _int_of(pinned)


def _int_of(value) -> Optional[int]:
    if isinstance(value, bool):
        return None
    if isinstance(value, int):
        return value
    if isinstance(value, str):
        try:
            return int(value)
        except ValueError:
            return None
    return None


def _usage(storage, account_id: str) -> dict:
    return {r["graphId"]: r for r in storage.query(account_id, USAGE_TABLE)}


def response_of(storage, account_id: str, row: dict, *, usage: Optional[dict] = None, names: Optional[dict] = None) -> dict:
    """The agent as the proxy's AgentResponse serializes it."""
    graph_id = row.get("graphId") or ""
    is_system = _owner(row) == SYSTEM
    names = {} if names is None else names
    nodes = []
    for n in _nodes_of(row):
        config = n.get("config") or "{}"
        ref = _instruction_ref(config)
        if ref is not None and ref not in names:
            found = _instruction_row(storage, account_id, *ref)
            names[ref] = found.get("name") if found else None
        nodes.append({"nodeId": n.get("nodeId") or "", "nodeType": n.get("nodeType") or "", "name": n.get("name") or "",
                      "config": config, "instructionName": names.get(ref) if ref else None})
    used = (usage if usage is not None else {graph_id: storage.get_item(account_id, USAGE_TABLE, {"graphId": graph_id})
                                             or {}}).get(graph_id) or {}
    return {
        "graphId": graph_id, "name": row.get("name") or "", "isDefault": bool(row.get("isDefault")),
        "entryPoint": row.get("entryPoint") or "", "maxIterations": int(row.get("maxIterations") or DEFAULT_MAX_ITERATIONS),
        "edges": row.get("edges") or "{}", "nodes": nodes, "layout": row.get("layout"), "inputName": row.get("inputName"),
        "isSystem": is_system, "requestType": None,
        "category": category_of([n["nodeType"] for n in nodes], row.get("category") or CONVERSATION),
        "createdAt": row.get("createdAt"), "updatedAt": row.get("updatedAt"), "version": _version(row),
        "usageCount": int(used.get("usageCount") or 0), "lastUsedAt": used.get("lastUsedAt"),
        "isTemplate": is_system and row.get("template") is not None,
    }


def _ensure_reference(storage) -> None:
    import reference

    reference.seed(storage)


# --- reads ------------------------------------------------------------------------

def listing(storage, account_id: str, category: Optional[str] = None) -> dict:
    """GET /agents: the System default first, then the partition's own agents, then the other System agents."""
    _ensure_reference(storage)
    usage = _usage(storage, account_id)
    names: dict = {}
    own = [response_of(storage, account_id, r, usage=usage, names=names)
           for r in storage.query(account_id, TABLE) if _live(r)] if account_id != SYSTEM else []
    agents = []
    for row in storage.query(SYSTEM, TABLE):
        if not _live(row):
            continue
        shown = response_of(storage, account_id, row, usage=usage, names=names)
        if row.get("isDefault"):
            agents.insert(0, shown)
        else:
            agents.append(shown)
    at = 1 if agents and agents[0]["isDefault"] else 0
    agents[at:at] = own
    wanted = category.strip().upper() if isinstance(category, str) and category.strip() else None
    return {"agents": [a for a in agents if wanted is None or a["category"] == wanted]}


def get_agent(storage, account_id: str, graph_id: str) -> dict:
    """GET /agents/{graphId}: the partition's own agent or a System one."""
    _ensure_reference(storage)
    row = find(storage, account_id, graph_id)
    if row is None:
        raise Refused(404, "AGENT_GRAPH_NOT_FOUND", graphId=graph_id)
    return response_of(storage, account_id, row)


def known_tool_names(storage, owner_id: str) -> set:
    """The tool names a step of the owner's agents may list: the built-ins and the
    owner's active tools as the runtime binds them (an MCP server's as `<server>_<tool>`)."""
    names = set(_builtin_tools())
    reader = getattr(storage, "tool_records", None)
    records = reader(owner_id) if callable(reader) else storage.query(owner_id, "CustomerTools")
    for record in records:
        if record.get("status") == "active":
            names.update(_model_facing_names(record))
    return names


def _builtin_tools() -> list:
    from pathlib import Path

    import graph

    path = Path(graph.__file__).with_name("builtin_tools.json")
    return json.loads(path.read_text(encoding="utf-8"))["tools"]


def _model_facing_names(record: dict) -> list:
    """CustomerTool.modelFacingNames."""
    name = (record.get("name") or "").strip()
    if record.get("provider") not in ("mcp", "host_mcp"):
        return [record.get("name") or ""]
    manifest = record.get("discoveredTools")
    if isinstance(manifest, str):
        try:
            manifest = json.loads(manifest)
        except ValueError:
            return []
    out = []
    for entry in manifest if isinstance(manifest, list) else []:
        remote = entry.get("name").strip() if isinstance(entry, dict) and isinstance(entry.get("name"), str) else ""
        if not remote:
            continue
        cleaned = "".join(c if c.isalnum() or c == "_" else "_" for c in remote).strip("_")
        out.append(f"{name}_{cleaned}".lower()[:64])
    return out


def _check(storage, account_id: str, graph: dict, category: Optional[str], owner_id: str) -> dict:
    from items import agent_validation

    return agent_validation.response(agent_validation.check(
        node_ids=[n["nodeId"] for n in graph["nodes"]],
        node_type_by_id={n["nodeId"]: n["nodeType"] for n in graph["nodes"]},
        entry_point=graph["entryPoint"], edges_json=graph["edges"], max_iterations=graph["maxIterations"],
        name=graph["name"], is_default=None, is_only_graph=False, node_patch_configs={},
        node_configs={n["nodeId"]: n["config"] for n in graph["nodes"]},
        request_variables=reads_request_variables(category), tool_names=known_tool_names(storage, owner_id),
        node_names={n["nodeId"]: n["name"] for n in graph["nodes"]}))


def validation_of(storage, account_id: str, graph_id: str) -> dict:
    """GET /agents/{graphId}/validation: every issue with the saved agent, and what each step can read."""
    agent = get_agent(storage, account_id, graph_id)
    return _check(storage, account_id, {**agent, "nodes": agent["nodes"]}, agent["category"],
                  SYSTEM if agent["isSystem"] else account_id)


def validation_of_draft(storage, account_id: str, graph: dict) -> dict:
    """The same check for an agent the editor holds, saved or not. Writes nothing."""
    stored = graph.get("category")
    asked = stored.upper() if isinstance(stored, str) and stored.upper() in CATEGORIES else CONVERSATION
    return _check(storage, account_id, graph, category_of([n["nodeType"] for n in graph["nodes"]], asked), account_id)


def stored_node_types(storage, account_id: str, node_ids) -> dict:
    """The stored type of each of these steps the partition, or else System, owns."""
    wanted = set(node_ids)
    if not wanted:
        return {}

    def types_of(owner):
        out = {}
        for row in storage.query(owner, TABLE):
            for n in row.get("nodes") or []:
                if n.get("nodeId") in wanted and n.get("nodeType"):
                    out[n["nodeId"]] = n["nodeType"]
        return out

    own = types_of(account_id)
    if wanted <= set(own) or account_id == SYSTEM:
        return own
    return {**types_of(SYSTEM), **own}


# --- commits --------------------------------------------------------------------

def _committed_category(current: Optional[dict], requested, node_types) -> str:
    asked = parse_category(requested.upper()) if isinstance(requested, str) else None
    if has_coding_step(node_types):
        return CODE
    if asked == CODE:
        was_code = current is not None and (current.get("category") == CODE
                                            or has_coding_step(n.get("nodeType") for n in current.get("nodes") or []))
        if not was_code:
            raise Refused(400, "AGENT_CATEGORY_CODE_NEEDS_CODING_STEP")
    if asked is not None and asked != CODE:
        return asked
    stored = (current or {}).get("category")
    if isinstance(stored, str) and stored.upper() in CATEGORIES and stored.upper() != CODE:
        return stored.upper()
    return CONVERSATION


def _stored_config(node_type: str, config: str) -> str:
    """A helper never calls helpers: a helper profile's own `subagents` in a Tools step's config is dropped."""
    if node_type != TOOL_EXECUTOR:
        return config
    obj = _object(config)
    helpers = obj.get("subagents") if obj is not None else None
    if not isinstance(helpers, list) or not any(isinstance(h, dict) and "subagents" in h for h in helpers):
        return config
    return _dump({**obj, "subagents": [{k: v for k, v in h.items() if k != "subagents"} if isinstance(h, dict) else h
                                       for h in helpers]})


def _names_instruction(config: str) -> bool:
    obj = _object(config)
    return obj is None or obj.get("instruction_id") is not None


def _validate_instruction_ref(storage, owner_id: str, node_id: str, config: str, node_type, required: bool) -> None:
    if node_type == GENERATION and (required or _names_instruction(config)):
        obj = _object(config)
        instruction_id = obj.get("instruction_id") if obj is not None else None
        if not isinstance(instruction_id, str):
            raise Refused(400, "AGENT_NODE_GENERATION_CONFIG_INVALID", nodeId=node_id)
        pinned = obj.get("instruction_version")
        if pinned is not None and _int_of(pinned) is None:
            raise Refused(400, "AGENT_NODE_GENERATION_CONFIG_INVALID", nodeId=node_id)
        _require_instruction(storage, owner_id, node_id, instruction_id, _int_of(pinned))
        return
    ref = _instruction_ref(config)
    if ref is not None:
        _require_instruction(storage, owner_id, node_id, *ref)


def _require_instruction(storage, owner_id, node_id, instruction_id, pinned) -> None:
    if pinned is None:
        latest = _instruction_row(storage, owner_id, instruction_id, None)
        if latest is None:
            raise Refused(400, "AGENT_NODE_INSTRUCTION_NOT_FOUND", nodeId=node_id, instructionId=instruction_id)
        return
    if _instruction_row(storage, owner_id, instruction_id, pinned) is None:
        raise Refused(400, "AGENT_NODE_INSTRUCTION_VERSION_NOT_FOUND", nodeId=node_id, instructionId=instruction_id,
                      version=pinned)


def _validate_helper_refs(storage, owner_id: str, node_id: str, config: str) -> None:
    from items import helpers

    for helper_id in helpers.helper_ids_of(config):
        if not helpers.is_usable_by(storage, owner_id, helper_id):
            raise Refused(400, "AGENT_NODE_HELPER_UNKNOWN", nodeId=node_id, helperId=helper_id)


def plan_commit(storage, owner_id: str, graph_id: str, current: Optional[dict], snapshot: dict, version: int,
                is_default: bool, *, is_default_changed: bool = False, validate: bool = True,
                fixed_ids: Optional[dict] = None) -> tuple[dict, dict]:
    """GraphService.planAgentCommit: checks `snapshot` and builds the row that
    publishes it as `version` over `current` (None for a new agent). A step the
    current agent has, of the same type, keeps its id; every other step gets one
    (`fixed_ids` names it, else a fresh one), and the edges, the layout and the
    steps that list steps follow. Returns (row, the snapshot as stored)."""
    from items import agent_validation

    if not (snapshot.get("name") or "").strip():
        raise Refused(400, "AGENT_NAME_BLANK")
    if not snapshot.get("nodes"):
        raise Refused(400, "AGENT_NODES_EMPTY")
    current_nodes = {n.get("nodeId"): n for n in _nodes_of(current)} if current else {}
    added = [n for n in snapshot["nodes"] if (current_nodes.get(n["nodeId"]) or {}).get("nodeType") != n["nodeType"]]
    validate_temp_ids([{"tempId": n["nodeId"], "nodeType": n["nodeType"], "name": n["name"]} for n in added])
    seen = set()
    for n in snapshot["nodes"]:
        if n["nodeId"] in seen:
            raise Refused(400, "AGENT_TEMP_ID_DUPLICATE", tempId=n["nodeId"])
        seen.add(n["nodeId"])
        if not n["name"].strip():
            raise Refused(400, "AGENT_NODE_NAME_MISSING", tempId=n["nodeId"])
    fixed = fixed_ids or {}
    id_map = {n["nodeId"]: fixed.get(n["nodeId"]) or new_node_id() for n in added}

    def id_of(node_id):
        return id_map.get(node_id, node_id)

    node_ids = [id_of(n["nodeId"]) for n in snapshot["nodes"]]
    edges = remap_edges(snapshot["edges"], id_map)
    layout = remap_layout(snapshot["layout"], id_map) if snapshot.get("layout") is not None else None
    entry = id_of(snapshot["entryPoint"])
    type_by_id = {id_of(n["nodeId"]): n["nodeType"] for n in snapshot["nodes"]}
    name_by_id = {id_of(n["nodeId"]): n["name"] for n in snapshot["nodes"]}
    config_by_id = {id_of(n["nodeId"]): remap_config(n["nodeType"], n["config"], id_map) for n in snapshot["nodes"]}
    category = _committed_category(current, snapshot.get("category"), type_by_id.values())
    fresh = set(id_map.values())
    changed = [i for i in node_ids if i in fresh or i not in current_nodes
               or current_nodes[i].get("config") != config_by_id[i] or current_nodes[i].get("name") != name_by_id[i]]

    if validate:
        only = is_default_changed and (owner_id == SYSTEM or len([r for r in storage.query(owner_id, TABLE)
                                                                  if _live(r)]) == 1)
        agent_validation.validate_agent_update(
            node_ids=node_ids, node_type_by_id=type_by_id, entry_point=entry, edges_json=edges,
            max_iterations=snapshot["maxIterations"], name=snapshot["name"],
            is_default=is_default if is_default_changed else None, is_only_graph=only,
            node_patch_configs={i: config_by_id[i] for i in changed}, node_configs=config_by_id,
            request_variables=reads_request_variables(category), tool_names=known_tool_names(storage, owner_id),
            node_names=name_by_id, stored_configs={i: n.get("config") or "{}" for i, n in current_nodes.items()})
        for i in changed:
            _validate_instruction_ref(storage, owner_id, i, config_by_id[i], type_by_id[i], reads_request_variables(category))
            _validate_helper_refs(storage, owner_id, i, config_by_id[i])

    now = common.now_iso()
    input_name = normalize_input_name(snapshot.get("inputName"))
    stored_nodes = [{"nodeId": id_of(n["nodeId"]), "nodeType": n["nodeType"], "name": n["name"],
                     "config": _stored_config(n["nodeType"], config_by_id[id_of(n["nodeId"])])} for n in snapshot["nodes"]]
    rows = []
    for node in stored_nodes:
        before = current_nodes.get(node["nodeId"])
        if node["nodeId"] in changed or before is None:
            rows.append({**node, "customerId": owner_id, "version": 0, "latestVersion": version,
                         "createdAt": (before or {}).get("createdAt") or now, "updatedAt": now})
        else:
            rows.append(before)
    kept = {k: v for k, v in (current or {}).items() if k not in ("layout", "category", "inputName", "deletedAt", "nodes")}
    row = {**kept, "graphId": graph_id, "version": 0, "customerId": owner_id, "name": snapshot["name"],
           "isDefault": bool(is_default), "nodeIds": node_ids, "edges": edges, "entryPoint": entry,
           "maxIterations": snapshot["maxIterations"], "latestVersion": version,
           "createdAt": (current or {}).get("createdAt") or now, "updatedAt": now, "nodes": rows}
    for key, value in (("layout", layout), ("category", category), ("inputName", input_name)):
        if value is not None:
            row[key] = value
    stored = {"name": snapshot["name"], "category": category, "maxIterations": snapshot["maxIterations"],
              "inputName": input_name, "entryPoint": entry, "edges": edges, "nodes": stored_nodes, "layout": layout}
    return row, stored


def _published(row: dict, account_id: str):
    from items import versions

    return versions.Published(owner_id=_owner(row), version=_version(row), snapshot=snapshot_of(row),
                              editable=_owner(row) == account_id, created_at=row.get("updatedAt") or row.get("createdAt"))


def _commit(storage, author_id: str, row: dict, stored: dict, current: Optional[dict], reason: str,
            details: Optional[dict] = None) -> None:
    """GraphService.commitAgent: writes the row and its version, recording the agent
    as it was first when the versioning system hasn't yet; 409 when it moved."""
    from items import versions

    owner, graph_id = row["customerId"], row["graphId"]
    with versions._LOCK:
        now = _live(storage.get_item(owner, TABLE, {"graphId": graph_id}))
        if current is None and now is not None:
            raise Refused(409, "VERSION_CHANGED_SINCE_DRAFT", base=0, current=_version(now))
        if current is not None and (now is None or _version(now) != _version(current)):
            raise Refused(409, "VERSION_CHANGED_SINCE_DRAFT", base=_version(current), current=_version(now))
        if current is not None:
            versions.adopt(storage, owner, ADAPTER, graph_id, _published(current, owner))
        storage.put_item(owner, TABLE, row)
        common.forget_tombstone(storage, owner, TABLE, graph_id)
        versions.put_version(storage, owner, VERSIONED_TYPE, graph_id, version=row["latestVersion"], owner_id=owner,
                             author_id=author_id, reason=reason, snapshot=stored, details=details)


def _snapshot_of_request(req: dict) -> dict:
    return {"name": req["name"],
            "category": parse_category(req["category"]) if req.get("category") is not None else CONVERSATION,
            "maxIterations": req["maxIterations"], "inputName": req.get("inputName"), "entryPoint": req["entryPoint"],
            "edges": req["edges"], "layout": req.get("layout"),
            "nodes": [{"nodeId": n["tempId"], "nodeType": n["nodeType"], "name": n["name"], "config": n["config"]}
                      for n in req["nodes"]]}


def create_graph_agent(storage, account_id: str, request: dict, *, author_id: str, reason: str = CREATED,
                       graph_id: Optional[str] = None, fixed_ids: Optional[dict] = None) -> dict:
    """POST /agents/graph (a CreateGraphAgentRequest dict, steps under temp ids): a new agent as its first version."""
    if not request["name"].strip():
        raise Refused(400, "AGENT_NAME_BLANK")
    if not request["nodes"]:
        raise Refused(400, "AGENT_NODES_EMPTY")
    validate_temp_ids(request["nodes"])
    graph_id = graph_id or new_graph_id()
    row, stored = plan_commit(storage, account_id, graph_id, None, _snapshot_of_request(request), 1,
                              bool(request.get("isDefault")), fixed_ids=fixed_ids)
    _commit(storage, author_id, row, stored, None, reason)
    return response_of(storage, account_id, row)


def create(storage, account_id: str, body, *, author_id: str) -> dict:
    return create_graph_agent(storage, account_id, decode_create(body), author_id=author_id)


def update_agent(storage, account_id: str, graph_id: str, body, *, author_id: str) -> dict:
    """PUT /agents/{graphId}: the proxy's partial update (names, settings, step patches,
    added and removed steps), validated whole and committed as the next version."""
    req = decode_update(body)
    _ensure_reference(storage)
    current = find(storage, account_id, graph_id)
    if current is None:
        raise Refused(404, "AGENT_GRAPH_NOT_FOUND", graphId=graph_id)
    if _owner(current) == SYSTEM:
        raise Refused(403, "AGENT_SYSTEM_READ_ONLY", graphId=graph_id)
    if _owner(current) != account_id:
        raise Refused(400, "AGENT_GRAPH_ID_NOT_FOUND", graphId=graph_id)
    snapshot = snapshot_of(current)
    current_ids = {n["nodeId"] for n in snapshot["nodes"]}
    remove = list(dict.fromkeys(req["removeNodeIds"] or []))
    for rid in remove:
        if rid not in current_ids:
            raise Refused(400, "AGENT_REMOVE_NODE_NOT_IN_GRAPH", nodeId=rid, graphId=graph_id)
    added = req["addNodes"] or []
    validate_temp_ids(added)
    for n in added:
        if n["tempId"] in current_ids:
            raise Refused(400, "AGENT_ADD_NODE_TEMP_ID_TAKEN", tempId=n["tempId"])
    patches = {p["nodeId"]: p for p in req["nodes"] or []}
    for pid in patches:
        if pid in remove:
            raise Refused(400, "AGENT_NODE_REMOVED_AND_PATCHED", nodeId=pid)
        if pid not in current_ids:
            raise Refused(400, "AGENT_NODE_NOT_IN_GRAPH", nodeId=pid, graphId=graph_id)
    nodes = [{**n, "name": patches[n["nodeId"]]["name"] if patches.get(n["nodeId"], {}).get("name") is not None else n["name"],
              "config": patches[n["nodeId"]]["config"] if patches.get(n["nodeId"], {}).get("config") is not None
              else n["config"]}
             for n in snapshot["nodes"] if n["nodeId"] not in remove]
    nodes += [{"nodeId": n["tempId"], "nodeType": n["nodeType"], "name": n["name"], "config": n["config"]} for n in added]
    pick = (lambda key: req[key] if req[key] is not None else snapshot[key])
    nxt = {"name": pick("name"), "maxIterations": pick("maxIterations"), "entryPoint": pick("entryPoint"),
           "edges": pick("edges"), "layout": pick("layout"), "category": pick("category"),
           "inputName": normalize_input_name(req["inputName"]) if req["inputName"] is not None else snapshot["inputName"],
           "nodes": nodes}
    is_default = req["isDefault"] if req["isDefault"] is not None else bool(current.get("isDefault"))
    row, stored = plan_commit(storage, account_id, graph_id, current, nxt, _version(current) + 1, is_default,
                              is_default_changed=req["isDefault"] is not None)
    _commit(storage, author_id, row, stored, current, COMMITTED)
    return response_of(storage, account_id, row)


def fork_agent(storage, account_id: str, graph_id: str, *, author_id: str) -> dict:
    """POST /agents/{graphId}/fork: a System agent as the partition's own editable copy,
    named `<name>-<version>-forked`; a fork of the System default becomes the default."""
    _ensure_reference(storage)
    source = _live(storage.get_item(SYSTEM, TABLE, {"graphId": graph_id}))
    if source is None or account_id == SYSTEM:
        raise Refused(404, "AGENT_GRAPH_NOT_FOUND", graphId=graph_id)
    version = _version(source)
    snapshot = snapshot_of(source)
    category = category_of([n["nodeType"] for n in snapshot["nodes"]], source.get("category") or CONVERSATION)
    forked_id = new_graph_id()
    row, stored = plan_commit(storage, account_id, forked_id, None,
                              {**snapshot, "name": f"{source.get('name') or 'Agent'}-{version}-forked", "category": category},
                              1, bool(source.get("isDefault")), validate=False)
    _commit(storage, author_id, row, stored, None, FORKED, {"forkedFrom": graph_id, "forkedFromVersion": str(version)})
    return response_of(storage, account_id, row)


def delete_agent(storage, account_id: str, graph_id: str) -> None:
    """DELETE /agents/{graphId}: the agent, its versions and drafts, its test runs and
    its coding preference. Another partition's and a System agent read as not found."""
    from items import coding_preferences, versions

    row = _live(storage.get_item(account_id, TABLE, {"graphId": graph_id})) if account_id != SYSTEM else None
    if row is None:
        raise Refused(404, "AGENT_GRAPH_NOT_FOUND", graphId=graph_id)
    with versions._LOCK:
        storage.delete_item(account_id, TABLE, {"graphId": graph_id})
        common.tombstone(storage, account_id, TABLE, graph_id)
        versions.delete_all(storage, account_id, VERSIONED_TYPE, graph_id)
    delete_all_test_runs(storage, account_id, graph_id)
    storage.delete_item(account_id, USAGE_TABLE, {"graphId": graph_id})
    coding_preferences.forget(storage, account_id, "agent", graph_id)


def record_use(storage, account_id: str, graph_id: str, at: Optional[str] = None) -> None:
    """One more chat turn ran this agent for this partition (GraphRepository.recordAgentUse)."""
    if not graph_id:
        return
    with _LOCK:
        row = storage.get_item(account_id, USAGE_TABLE, {"graphId": graph_id}) or {"graphId": graph_id}
        storage.put_item(account_id, USAGE_TABLE, {**row, "usageCount": int(row.get("usageCount") or 0) + 1,
                                                   "lastUsedAt": at or common.now_iso()})


# --- versioning -------------------------------------------------------------------

class AgentsAdapter:
    """Agents in the versioning system (AgentVersionAdapter): a version is the agent
    as the editor holds it; its published copy is the agent's row."""
    type = VERSIONED_TYPE

    def published(self, storage, account_id, item_id):
        row = find(storage, account_id, item_id)
        if row is None or _owner(row) not in (account_id, SYSTEM):
            return None
        return _published(row, account_id)

    def normalize(self, snapshot) -> dict:
        try:
            return decode_editor_graph(snapshot)
        except Refused:
            raise Refused(400, "VERSION_DRAFT_INVALID", problem="it is not an agent")

    def publish(self, storage, account_id, item_id, published, snapshot, version, *, author_id):
        current = find(storage, account_id, item_id)
        if current is None:
            raise Refused(404, "AGENT_GRAPH_NOT_FOUND", graphId=item_id)
        owner = _owner(current)
        row, stored = plan_commit(storage, owner, item_id, current, self.normalize(snapshot), version,
                                  bool(current.get("isDefault")))
        storage.put_item(owner, TABLE, row)
        return stored

    def render(self, storage, account_id, snapshot) -> str:
        from items import agent_spec

        return agent_spec.render_snapshot(storage, account_id, self.normalize(snapshot))


ADAPTER = AgentsAdapter()


# --- test runs (AgentTestRunRepository) ------------------------------------------------

def _run_key(graph_id: str, run_id: str) -> str:
    return f"{graph_id}#{run_id}"


def _graph_id_or_refuse(graph_id) -> str:
    if not isinstance(graph_id, str) or not _GRAPH_ID.match(graph_id):
        raise common.missing("graphId")
    return graph_id


def save_test_run(storage, account_id: str, detail: dict) -> None:
    """Keeps a finished Try it run (SavedTestRunDetail) with its agent until deleted."""
    run = detail["run"]
    storage.put_item(account_id, TEST_RUNS_TABLE, {"runKey": _run_key(run["graphId"], run["id"]),
                                                   "run": _dump(run), "record": _dump(detail)})


def test_runs(storage, account_id: str, graph_id) -> dict:
    """GET /agents/{graphId}/test-runs: the partition's saved runs of the agent, newest first."""
    graph_id = _graph_id_or_refuse(graph_id)
    rows = storage.query(account_id, TEST_RUNS_TABLE, prefix=f"{graph_id}#", newest_first=True)
    return {"runs": [run for r in rows if (run := common.json_or_none(r.get("run"))) is not None]}


def test_run(storage, account_id: str, graph_id, run_id) -> dict:
    graph_id = _graph_id_or_refuse(graph_id)
    if not isinstance(run_id, str) or not _RUN_ID.match(run_id):
        raise Refused(404, "AGENT_TEST_RUN_NOT_FOUND")
    row = storage.get_item(account_id, TEST_RUNS_TABLE, {"runKey": _run_key(graph_id, run_id)})
    detail = common.json_or_none((row or {}).get("record"))
    if detail is None:
        raise Refused(404, "AGENT_TEST_RUN_NOT_FOUND")
    return detail


def delete_test_run(storage, account_id: str, graph_id, run_id) -> None:
    test_run(storage, account_id, graph_id, run_id)
    storage.delete_item(account_id, TEST_RUNS_TABLE, {"runKey": _run_key(graph_id, run_id)})


def delete_all_test_runs(storage, account_id: str, graph_id) -> dict:
    rows = storage.query(account_id, TEST_RUNS_TABLE, prefix=f"{graph_id}#")
    for r in rows:
        storage.delete_item(account_id, TEST_RUNS_TABLE, {"runKey": r["runKey"]})
    return {"deleted": len(rows)}


def test_run_version(storage, account_id: str, graph_id: str) -> tuple[int, bool]:
    """The agent version a Try it run of the agent runs, and whether it is the person's draft
    (GenerationOrchestrator.testRunVersionOf): the draft's base version, else the published one."""
    from items import versions

    draft = versions.get_draft(storage, account_id, VERSIONED_TYPE, graph_id)
    if draft is not None:
        return int(draft.get("baseVersion") or 1), True
    return _version(find(storage, account_id, graph_id)), False


def draft_to_run(storage, account_id: str, graph_id: str) -> Optional[dict]:
    """The person's draft of the agent as a run reads an agent, {"graph": <CustomerGraphs record>,
    "nodes": [...]} (GenerationOrchestrator.draftToRun), so Try it runs what they are editing;
    None, and the published agent runs, when there is no draft or it can't be read."""
    from items import versions

    draft = versions.get_draft(storage, account_id, VERSIONED_TYPE, graph_id)
    if draft is None:
        return None
    try:
        graph = decode_editor_graph(common.json_or_none(draft.get("snapshot")))
    except Refused:
        logger.warning("The draft of agent %s can't be read; Try it runs the published agent", graph_id)
        return None
    nodes = [{"nodeId": n["nodeId"], "nodeType": n["nodeType"], "name": n["name"], "config": n["config"] or "{}",
              "customerId": account_id} for n in graph["nodes"]]
    record = {"graphId": graph_id, "customerId": account_id, "name": graph["name"], "entryPoint": graph["entryPoint"],
              "edges": graph["edges"], "maxIterations": int(graph["maxIterations"] or DEFAULT_MAX_ITERATIONS),
              "nodeIds": [n["nodeId"] for n in nodes]}
    for key in ("inputName", "category"):
        if graph.get(key) is not None:
            record[key] = graph[key]
    return {"graph": record, "nodes": nodes}


def test_run_body(storage, account_id: str, graph_id: str, body) -> dict:
    """POST /agents/{graphId}/test-runs: the generate body of a Try it run of the agent
    (the proxy starts one as generate-text-stream with testRun)."""
    if not isinstance(body, dict):
        raise _bad()
    get_agent(storage, account_id, graph_id)
    return {k: v for k, v in body.items() if k not in ("conversationId", "selectedResponseId", "regenerateMessageId")} | {
        "agentId": graph_id, "testRun": True}


# --- request agents -------------------------------------------------------------------

def request_agents(storage, account_id: str) -> dict:
    """GET /request-agents: every default action. This Mac has no SYSTEM map nor
    overrides: each runs on the bundled built-in prompts."""
    import reference

    return {"entries": [{"requestType": t["requestType"], "displayName": t["displayName"],
                         "templateVariables": list(t["templateVariables"]), "entry": None,
                         "platformAgentName": None, "platformGraphId": None} for t in reference.request_types()]}


# --- reference data and the Build store import -------------------------------------------

def _row_of_response(agent: dict, owner: str) -> dict:
    nodes = [{"nodeId": n["nodeId"], "nodeType": n["nodeType"], "name": n["name"], "config": n.get("config") or "{}",
              "customerId": owner, "version": 0, "latestVersion": int(agent.get("version") or 1),
              "createdAt": agent.get("createdAt"), "updatedAt": agent.get("updatedAt")} for n in agent["nodes"]]
    row = {"graphId": agent["graphId"], "version": 0, "customerId": owner, "name": agent["name"],
           "isDefault": bool(agent.get("isDefault")), "nodeIds": [n["nodeId"] for n in agent["nodes"]],
           "edges": agent.get("edges") or "{}", "entryPoint": agent["entryPoint"],
           "maxIterations": int(agent.get("maxIterations") or DEFAULT_MAX_ITERATIONS),
           "latestVersion": int(agent.get("version") or 1), "createdAt": agent.get("createdAt") or common.now_iso(),
           "updatedAt": agent.get("updatedAt") or agent.get("createdAt") or common.now_iso(), "nodes": nodes}
    for key in ("layout", "inputName", "template"):
        if agent.get(key) is not None:
            row[key] = agent[key]
    row["category"] = category_of([n["nodeType"] for n in agent["nodes"]], agent.get("category") or CONVERSATION)
    return row


def template_agent(storage, file: str, text: str, at: str) -> dict:
    """A bundled template spec as the System agent the proxy seeds from it
    (AgentTemplateService.seed): its graph and step ids derived from the file
    name, version 1, marked with the file. engine/reference/agents holds the
    result; a test keeps it equal to what this builds from the spec."""
    from items import agent_spec

    req = agent_spec.template_request(text, storage)
    graph_id = seeded_id("GRP", "agent-template", file)
    fixed = {n["tempId"]: seeded_id("NOD", "agent-template", f"{file}#{n['tempId']}") for n in req["nodes"]}
    validate_temp_ids(req["nodes"])
    row, _ = plan_commit(storage, SYSTEM, graph_id, None, _snapshot_of_request(req), 1, False, fixed_ids=fixed)
    row = {**row, "template": file, "createdAt": at, "updatedAt": at,
           "nodes": [{**n, "createdAt": at, "updatedAt": at} for n in row["nodes"]]}
    return {**response_of(storage, SYSTEM, row), "template": file}


def seed_system(storage, system_agents) -> None:
    """The bundled System agents as System rows; a former System agent the reference no longer has goes."""
    wanted = {a["graphId"] for a in system_agents}
    for row in storage.query(SYSTEM, TABLE):
        if row["graphId"] not in wanted:
            storage.delete_item(SYSTEM, TABLE, {"graphId": row["graphId"]})
    for agent in system_agents:
        storage.put_item(SYSTEM, TABLE, _row_of_response(agent, SYSTEM))


def _is_agent(spec) -> bool:
    return isinstance(spec, dict) and isinstance(spec.get("graphId"), str) and spec["graphId"] \
        and isinstance(spec.get("name"), str) and isinstance(spec.get("entryPoint"), str) \
        and isinstance(spec.get("nodes"), list) and spec["nodes"] \
        and all(isinstance(n, dict) and isinstance(n.get("nodeId"), str) and isinstance(n.get("nodeType"), str)
                for n in spec["nodes"])


def import_build_store(src, storage) -> int:
    """This Mac's Build store agents (build_agents, build_agent_versions,
    build_agent_drafts) as the engine's rows, ids and partitions kept: each agent
    its CustomerGraphs row, each version its EntityVersions row, each draft the
    partition's draft. A deleted agent is a tombstone; a row the engine has stays."""
    from items import build_rows as build_import
    from items import versions

    def has(table):
        return src.execute("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?", (table,)).fetchone()

    count = 0
    live = set()
    for r in src.execute("SELECT * FROM build_agents ORDER BY rowid").fetchall() if has("build_agents") else []:
        account, graph_id = r["account_id"], r["id"]
        if r["deleted_at"]:
            build_import._tombstone_new(storage, account, TABLE, graph_id, r["deleted_at"])
            continue
        spec = common.json_or_none(r["spec_json"])
        if not _is_agent(spec) or spec["graphId"] != graph_id:
            continue
        live.add((account, graph_id))
        row = _row_of_response({**spec, "updatedAt": spec.get("updatedAt") or r["updated_at"]}, account)
        count += build_import.put_new(storage, account, TABLE, {"graphId": graph_id}, row)
    for r in src.execute("SELECT * FROM build_agent_versions ORDER BY rowid").fetchall() \
            if has("build_agent_versions") else []:
        account, graph_id = r["account_id"], r["agent_id"]
        record = common.json_or_none(r["spec_json"])
        if (account, graph_id) not in live or not isinstance(record, dict) or not isinstance(record.get("snapshot"), dict):
            continue
        key = {"versionKey": versions.version_key(VERSIONED_TYPE, graph_id, int(r["version"]))}
        if storage.get_item(account, versions.TABLE, key) is None:
            row = versions.put_version(storage, account, VERSIONED_TYPE, graph_id, version=int(r["version"]),
                                       owner_id=account, author_id=record.get("authorId") or account,
                                       reason=record.get("reason") or COMMITTED, snapshot=record["snapshot"],
                                       created_at=r["created_at"], message=record.get("message"),
                                       details=record.get("details") or None)
            if isinstance(record.get("authorName"), str) and record["authorName"]:
                storage.put_item(account, versions.TABLE, {**row, "authorName": record["authorName"]})
            count += 1
    for r in src.execute("SELECT * FROM build_agent_drafts ORDER BY rowid").fetchall() \
            if has("build_agent_drafts") else []:
        account, graph_id = r["account_id"], r["agent_id"]
        draft = common.json_or_none(r["draft_json"])
        if (account, graph_id) not in live or not isinstance(draft, dict) or not isinstance(draft.get("snapshot"), dict):
            continue
        key = {"versionKey": versions.draft_key(VERSIONED_TYPE, graph_id)}
        item = {**key, "entityKey": versions.entity_key(VERSIONED_TYPE, graph_id), "type": VERSIONED_TYPE,
                "entityId": graph_id, "authorId": account, "baseVersion": int(draft.get("baseVersion") or 0),
                "rev": int(draft.get("rev") or 1), "updatedAt": r["updated_at"], "snapshot": _dump(draft["snapshot"])}
        if draft.get("restoredFrom") is not None:
            item["restoredFrom"] = int(draft["restoredFrom"])
        count += build_import.put_new(storage, account, versions.TABLE, key, item)
    return count


def _register() -> None:
    from items import versions

    versions.register(ADAPTER)


_register()
