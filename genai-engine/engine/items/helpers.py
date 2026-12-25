"""The account's helper library (HelperService, HelperActivity): subagent
profiles any of the account's agents may call through spawn_agent (an LLM
step lists the helperIds it may call, or runs as one with `helper`).

CustomerHelpers rows, as the proxy's HelperRepository writes them: helperId,
name, description, prompt?, instructionId?, instructionVersion?, vendor?,
model?, tools, maxRounds?, maxTurnTokens?, createdAt?, updatedAt?. Built-ins
(reference/helpers/builtin-helpers.json) are System rows every partition
sees and none can change; the engine's read side (storage.helper_rows,
graph.helper_loader) reads these rows as they are. `usedBy` is derived from
the partition's agents (CustomerGraphs rows with their steps embedded).
"""
import json
import re
import uuid
from typing import Optional

from items import common
from items.common import Refused

TABLE = "CustomerHelpers"
GRAPHS = "CustomerGraphs"
SYSTEM = "System"
GENERAL_HELPER_ID = "HLP_GENERAL"
MAX_NAME_LENGTH = 60
NAME_PATTERN = re.compile(r"[A-Za-z0-9 _()-]+")
HELPER_TOOLS = ("search_knowledge_base", "web_search", "generate_pdf", "write_todos", "fs_write", "fs_read", "fs_list")
_PROFILE_FIELDS = ("description", "prompt", "instructionId", "instructionVersion", "vendor", "model", "tools",
                   "maxRounds", "maxTurnTokens")


class HelperInUse(Refused):
    """409: agents still list the helper; the body names them (HelperInUseResponse, without the English)."""

    def __init__(self, used_by: list):
        super().__init__(409, "HELPER_IN_USE", count=len(used_by))
        self.used_by = used_by

    def body(self) -> dict:
        return {**super().body(), "usedBy": self.used_by}


def helper(**fields) -> dict:
    """A Helper as the proxy serializes it, every field present."""
    return {"id": fields.get("id", ""), "name": fields.get("name", ""), "description": fields.get("description", ""),
            "prompt": fields.get("prompt"), "instructionId": fields.get("instructionId"),
            "instructionVersion": fields.get("instructionVersion"), "vendor": fields.get("vendor"),
            "model": fields.get("model"), "tools": list(fields.get("tools") or []), "maxRounds": fields.get("maxRounds"),
            "maxTurnTokens": fields.get("maxTurnTokens"), "builtIn": bool(fields.get("builtIn", False)),
            "createdAt": fields.get("createdAt"), "updatedAt": fields.get("updatedAt"),
            "usedBy": list(fields.get("usedBy") or [])}


def _int_or_none(value) -> Optional[int]:
    if value is None or isinstance(value, bool):
        return None
    try:
        return int(value)
    except (TypeError, ValueError):
        return None


def helper_of(row: dict) -> Optional[dict]:
    """A CustomerHelpers row as a Helper (HelperRepository.itemToHelper); None without an id or a name."""
    if not isinstance(row.get("helperId"), str) or not isinstance(row.get("name"), str):
        return None
    tools = row.get("tools")
    return helper(id=row["helperId"], name=row["name"], description=row.get("description") or "",
                  prompt=row.get("prompt"), instructionId=row.get("instructionId"),
                  instructionVersion=_int_or_none(row.get("instructionVersion")), vendor=row.get("vendor"),
                  model=row.get("model"), tools=[t for t in tools if isinstance(t, str)] if isinstance(tools, list) else [],
                  maxRounds=_int_or_none(row.get("maxRounds")), maxTurnTokens=_int_or_none(row.get("maxTurnTokens")),
                  createdAt=row.get("createdAt"), updatedAt=row.get("updatedAt"))


def row_of(h: dict) -> dict:
    """A Helper as its CustomerHelpers row (HelperRepository.putHelper): absent fields aren't written."""
    row = {"helperId": h["id"], "name": h["name"], "description": h.get("description") or ""}
    for key in ("prompt", "instructionId", "instructionVersion", "vendor", "model"):
        if h.get(key) is not None:
            row[key] = h[key]
    row["tools"] = list(h.get("tools") or [])
    for key in ("maxRounds", "maxTurnTokens", "createdAt", "updatedAt"):
        if h.get(key) is not None:
            row[key] = h[key]
    return row


def builtins() -> list[dict]:
    """The built-in helpers (HelperService.builtIns), marked builtIn."""
    import reference

    return [helper(**{**b, "builtIn": True}) for b in reference.builtin_helpers()]


def _builtin_ids() -> set:
    return {b["id"] for b in builtins()}


def _own(storage, account_id: str) -> list[dict]:
    return [h for h in (helper_of(r) for r in storage.query(account_id, TABLE)) if h is not None]


def _own_one(storage, account_id: str, helper_id: str) -> Optional[dict]:
    row = storage.get_item(account_id, TABLE, {"helperId": helper_id}) if helper_id else None
    return helper_of(row) if row is not None else None


def seed_builtins(storage, bundled) -> None:
    """HelperService.seedBuiltIns: each built-in as a System row, written only when
    missing or changed (createdAt kept); a System row no longer built in goes."""
    wanted = [helper(**b) for b in bundled]
    stored = {h["id"]: h for h in _own(storage, SYSTEM)}
    ids = {h["id"] for h in wanted}
    for helper_id in stored:
        if helper_id not in ids:
            storage.delete_item(SYSTEM, TABLE, {"helperId": helper_id})
    for h in wanted:
        current = stored.get(h["id"])
        if current is None or {**current, "createdAt": None, "updatedAt": None} != h:
            stamp = common.now_iso()
            storage.put_item(SYSTEM, TABLE, row_of({**h, "createdAt": (current or {}).get("createdAt") or stamp,
                                                    "updatedAt": stamp}))


# --- config reads ---------------------------------------------------------------

def _config_object(config) -> Optional[dict]:
    if isinstance(config, dict):
        return config
    if not isinstance(config, str):
        return None
    try:
        value = json.loads(config)
    except ValueError:
        return None
    return value if isinstance(value, dict) else None


def _content(value) -> Optional[str]:
    """A JSON primitive's content (kotlinx contentOrNull): text as is, true/false, a number's digits."""
    if value is None or isinstance(value, (dict, list)):
        return None
    if isinstance(value, bool):
        return "true" if value else "false"
    return getattr(value, "text", None) or (value if isinstance(value, str) else str(value))


def callable_helper_ids_of(config) -> list:
    """The helperIds an LLM step may call through spawn_agent (empty for any other config)."""
    obj = _config_object(config)
    listed = obj.get("helperIds") if obj is not None else None
    return [c for c in (_content(v) for v in listed) if c is not None] if isinstance(listed, list) else []


def helper_ids_of(config) -> list:
    """The helpers an LLM step's config (JSON text or object) uses: the helperIds it
    may call, then the helper it runs as (`helper`)."""
    obj = _config_object(config)
    if obj is None:
        return []
    runs_as = obj.get("helper") if isinstance(obj.get("helper"), str) and obj["helper"].strip() else None
    return list(dict.fromkeys(callable_helper_ids_of(obj) + ([runs_as] if runs_as else [])))


def _usage(storage, account_id: str) -> dict:
    """helperId -> the partition's agents whose steps list it ({agentId, name})."""
    usage: dict = {}
    for graph in storage.query(account_id, GRAPHS):
        if graph.get("deletedAt") or not isinstance(graph.get("graphId"), str):
            continue
        configs = {n.get("nodeId"): n.get("config") for n in graph.get("nodes") or [] if isinstance(n, dict)}
        ids = {}
        for node_id in graph.get("nodeIds") or []:
            for helper_id in helper_ids_of(configs.get(node_id) or "{}"):
                ids[helper_id] = True
        for helper_id in ids:
            usage.setdefault(helper_id, []).append({"agentId": graph["graphId"], "name": graph.get("name") or ""})
    return usage


# --- matching and names (the spec import's) -----------------------------------

def same_helper(a: dict, b: dict) -> bool:
    """Same name (any case) and the same profile."""
    return a["name"].lower() == b["name"].lower() and all(a.get(k) == b.get(k) for k in _PROFILE_FIELDS)


def free_name(name: str, library: list) -> str:
    """`name`, or "name (2)", "(3)"... when a helper in `library` already has it,
    shortened so the result is still a valid name."""
    taken = {h["name"].lower() for h in library}
    if name.lower() not in taken:
        return name
    n = 2
    while True:
        suffix = f" ({n})"
        candidate = name[:MAX_NAME_LENGTH - len(suffix)].rstrip() + suffix
        if candidate.lower() not in taken:
            return candidate
        n += 1


def profile_problems(req: dict) -> list:
    """What's wrong with a helper's own fields (its name's uniqueness and
    instruction aside), each as the refusal a person sees."""
    issues = []
    name = (req.get("name") or "").strip()
    if not name:
        issues.append(Refused(400, "HELPER_NAME_MISSING"))
    elif len(name) > MAX_NAME_LENGTH:
        issues.append(Refused(400, "HELPER_NAME_TOO_LONG", max=MAX_NAME_LENGTH))
    elif not NAME_PATTERN.fullmatch(name):
        issues.append(Refused(400, "HELPER_NAME_INVALID"))
    if not (req.get("description") or "").strip():
        issues.append(Refused(400, "HELPER_DESCRIPTION_MISSING"))
    unknown = list(dict.fromkeys(t.strip() for t in req.get("tools") or [] if t.strip() and t.strip() not in HELPER_TOOLS))
    if unknown:
        issues.append(Refused(400, "HELPER_TOOLS_NOT_ALLOWED", tools=", ".join(unknown), allowed=", ".join(HELPER_TOOLS)))
    if (req.get("vendor") or "").strip() and not (req.get("model") or "").strip():
        issues.append(Refused(400, "HELPER_VENDOR_NEEDS_MODEL"))
    if req.get("maxRounds") is not None and not 1 <= req["maxRounds"] <= 100:
        issues.append(Refused(400, "HELPER_MAX_ROUNDS_OUT_OF_RANGE", maxRounds=req["maxRounds"]))
    if req.get("maxTurnTokens") is not None and not 1_000 <= req["maxTurnTokens"] <= 500_000:
        issues.append(Refused(400, "HELPER_MAX_TURN_TOKENS_OUT_OF_RANGE", maxTurnTokens=req["maxTurnTokens"]))
    return issues


def from_request(req: dict) -> dict:
    """The helper an UpsertHelperRequest describes, its fields cleaned as a save keeps them."""
    instruction_id = req.get("instructionId")
    return helper(name=(req.get("name") or "").strip(), description=(req.get("description") or "").strip(),
                  prompt=(req.get("prompt") or "").strip() or None, instructionId=instruction_id,
                  instructionVersion=req.get("instructionVersion") if instruction_id is not None else None,
                  vendor=(req.get("vendor") or "").strip() or None, model=(req.get("model") or "").strip() or None,
                  tools=list(dict.fromkeys(t.strip() for t in req.get("tools") or [] if t.strip())),
                  maxRounds=req.get("maxRounds"), maxTurnTokens=req.get("maxTurnTokens"))


# --- instructions a helper names ---------------------------------------------------

def _instruction_rows(storage, account_id: str, instruction_id: str) -> list:
    """The instruction's version rows: the partition's, else System's (the proxy's lookup by id)."""
    for owner in dict.fromkeys((account_id, SYSTEM)):
        rows = storage.query(owner, "Instructions", prefix=f"{instruction_id}#")
        if rows:
            return rows
    return []


# --- the API ------------------------------------------------------------------------

def _request(body) -> dict:
    """An UpsertHelperRequest (kotlinx decoding: a missing name or a field of the wrong type is a bad request)."""
    if not isinstance(body, dict) or not isinstance(body.get("name"), str):
        raise Refused(400, "INVALID_REQUEST_FORMAT")

    def field(name, kind, default=None):
        value = body.get(name)
        if value is None:
            return default
        if kind is int:
            if isinstance(value, bool) or not isinstance(value, (int, float)) or int(value) != value:
                raise Refused(400, "INVALID_REQUEST_FORMAT")
            return int(value)
        if not isinstance(value, kind):
            raise Refused(400, "INVALID_REQUEST_FORMAT")
        return value

    tools = field("tools", list, [])
    if not all(isinstance(t, str) for t in tools):
        raise Refused(400, "INVALID_REQUEST_FORMAT")
    return {"name": body["name"], "description": field("description", str, ""), "prompt": field("prompt", str),
            "instructionId": field("instructionId", str), "instructionVersion": field("instructionVersion", int),
            "vendor": field("vendor", str), "model": field("model", str), "tools": tools,
            "maxRounds": field("maxRounds", int), "maxTurnTokens": field("maxTurnTokens", int)}


def _validate(storage, account_id: str, req: dict, self_id: Optional[str]) -> dict:
    problems = profile_problems(req)
    if problems:
        raise problems[0]
    name = req["name"].strip()
    if any(h["id"] != self_id and h["name"].lower() == name.lower() for h in builtins() + _own(storage, account_id)):
        raise Refused(400, "HELPER_NAME_TAKEN", name=name)
    instruction_id = (req.get("instructionId") or "").strip() or None
    if instruction_id is not None:
        held = [_int_or_none(r.get("version")) or 1 for r in _instruction_rows(storage, account_id, instruction_id)]
        version = req.get("instructionVersion")
        if version is None:
            version = max(held) if held else None
        if version is None:
            raise Refused(400, "HELPER_INSTRUCTION_NOT_FOUND", instructionId=instruction_id)
        if version not in held:
            raise Refused(400, "HELPER_INSTRUCTION_VERSION_NOT_FOUND", instructionId=instruction_id, version=version)
    return {**from_request({**req, "instructionId": instruction_id}), "id": self_id or ""}


def _own_or_refuse(storage, account_id: str, helper_id: str) -> dict:
    if helper_id in _builtin_ids():
        raise Refused(403, "HELPER_BUILT_IN_READ_ONLY")
    found = _own_one(storage, account_id, helper_id)
    if found is None:
        raise Refused(404, "HELPER_NOT_FOUND", helperId=helper_id)
    return found


def library(storage, account_id: str) -> list[dict]:
    """The built-ins first, then the partition's own helpers by name (without usedBy)."""
    ids = _builtin_ids()
    own = sorted((h for h in _own(storage, account_id) if h["id"] not in ids), key=lambda h: h["name"].lower())
    return builtins() + own


def find_visible(storage, account_id: str, helper_id: str) -> Optional[dict]:
    """A built-in, or the partition's own helper; None when the partition can't see it."""
    return next((b for b in builtins() if b["id"] == helper_id), None) or _own_one(storage, account_id, helper_id)


def listing(storage, account_id: str) -> dict:
    """GET /helpers: GetHelpersResponse, built-ins first."""
    usage = _usage(storage, account_id)
    return {"helpers": [{**h, "usedBy": usage.get(h["id"], [])} for h in library(storage, account_id)]}


def get(storage, account_id: str, helper_id: str) -> dict:
    """GET /helpers/{helperId}: the helper with the agents that use it."""
    found = find_visible(storage, account_id, helper_id)
    if found is None:
        raise Refused(404, "HELPER_NOT_FOUND", helperId=helper_id)
    return {**found, "usedBy": _usage(storage, account_id).get(helper_id, [])}


def create(storage, account_id: str, body) -> dict:
    """POST /helpers: an UpsertHelperRequest as a new helper."""
    clean = _validate(storage, account_id, _request(body), None)
    stamp = common.now_iso()
    made = {**clean, "id": f"HLP{uuid.uuid4().hex[:12].upper()}", "createdAt": stamp, "updatedAt": stamp}
    storage.put_item(account_id, TABLE, row_of(made))
    return made


def update(storage, account_id: str, helper_id: str, body) -> dict:
    """PUT /helpers/{helperId}: every agent that uses it gets the change. A built-in 403, another's 404."""
    req = _request(body)
    existing = _own_or_refuse(storage, account_id, helper_id)
    clean = _validate(storage, account_id, req, helper_id)
    saved = {**clean, "createdAt": existing.get("createdAt"), "updatedAt": common.now_iso()}
    storage.put_item(account_id, TABLE, row_of(saved))
    return {**saved, "usedBy": _usage(storage, account_id).get(helper_id, [])}


def delete(storage, account_id: str, helper_id: str) -> None:
    """DELETE /helpers/{helperId} (204): a built-in 403, another's 404, one an agent
    still lists 409 (HelperInUse). A failed usage read fails the delete."""
    _own_or_refuse(storage, account_id, helper_id)
    used_by = _usage(storage, account_id).get(helper_id, [])
    if used_by:
        raise HelperInUse(used_by)
    storage.delete_item(account_id, TABLE, {"helperId": helper_id})
    common.tombstone(storage, account_id, TABLE, helper_id)


def is_usable_by(storage, owner_id: str, helper_id: str) -> bool:
    """True when the owner's agents may list the helper: its own or a built-in."""
    return helper_id in _builtin_ids() or _own_one(storage, owner_id, helper_id) is not None
