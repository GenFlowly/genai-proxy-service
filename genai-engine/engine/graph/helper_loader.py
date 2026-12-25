"""Helpers from the account's helper library (the proxy's CustomerHelpers
table: PK customerId, "System" for the built-ins; SK helperId).

An LLM step lists the helperIds it may call. Before a run, those ids are
loaded for the requesting account (its own rows, then the built-ins) and
handed to the run's Tools steps as their spawn_agent profiles, so the rest of
the runtime (the "Available agent types" listing, spawn_agent, the child
loop) is unchanged. Rows are read on every run: an edited helper applies to
every agent that lists it on the next turn.
"""
import logging
import os

from graph import node_types
from graph.tools_runtime import all_builtin_tool_names
import ports
from ports.cloud.lazy import boto3

logger = logging.getLogger(__name__)

HELPERS_TABLE = os.environ.get("CUSTOMER_HELPERS_TABLE", "CustomerHelpers")
SYSTEM_OWNER = "System"

# Set on a Tools step's config when its helpers come from the library: the
# agent may call exactly those, with no implicit general helper.
LIBRARY_ONLY_KEY = "library_helpers_only"

_dynamodb = None


def _get_dynamodb():
    global _dynamodb
    if _dynamodb is None:
        _dynamodb = boto3.resource("dynamodb", region_name=os.getenv("AWS_REGION", "us-east-1"))
    return _dynamodb


def _profile(row: dict) -> dict:
    """A library row as the runtime profile graph.subagent expects."""
    profile = {
        "name": row["name"],
        "description": row.get("description", ""),
        "tools": list(row.get("tools") or []),
    }
    for src, dst in (("prompt", "prompt"), ("instructionId", "instruction_id"), ("vendor", "vendor"), ("model", "model")):
        if row.get(src):
            profile[dst] = row[src]
    for src, dst in (("instructionVersion", "instruction_version"), ("maxRounds", "max_iterations"),
                     ("maxTurnTokens", "max_turn_tokens")):
        if row.get(src) is not None:
            profile[dst] = int(row[src])
    return profile


def _rows(customer_id: str, helper_ids: list[str]) -> dict[str, dict]:
    """helperId -> row for the ids this account can use: its own, else a built-in."""
    ids = list(dict.fromkeys(i for i in helper_ids if i))
    if not ids:
        return {}
    if (store := ports.installed("storage")) is not None:
        return store.helper_rows(customer_id, ids)
    keys = [{"customerId": owner, "helperId": i} for i in ids for owner in {customer_id, SYSTEM_OWNER}]
    rows: dict[tuple[str, str], dict] = {}
    request = {HELPERS_TABLE: {"Keys": keys}}
    while request:
        response = _get_dynamodb().batch_get_item(RequestItems=request)
        for row in response.get("Responses", {}).get(HELPERS_TABLE, []):
            rows[(row["customerId"], row["helperId"])] = row
        request = response.get("UnprocessedKeys") or None
    found = {}
    for helper_id in ids:
        row = rows.get((customer_id, helper_id)) or rows.get((SYSTEM_OWNER, helper_id))
        if row is None:
            logger.warning("Helper %s is not in customer %s's library — skipped", helper_id, customer_id)
            continue
        found[helper_id] = row
    return found


def load_helpers(customer_id: str, helper_ids: list[str]) -> list[dict]:
    """Profiles for the helper_ids this account can use, in the given order.
    An id that is neither the account's nor a built-in is skipped."""
    rows = _rows(customer_id, helper_ids)
    return [_profile(rows[i]) for i in dict.fromkeys(helper_ids) if i in rows]


def _set(node_type_map: dict, node_configs: dict, node_id: str, config: dict) -> None:
    original = node_configs.get(node_id)
    node_configs[node_id] = config
    node_type = node_type_map.get(node_id)
    if node_type and node_configs.get(node_type) is original:
        node_configs[node_type] = config


def _runs_as(profile: dict, config: dict, customer_id: str | None = None) -> dict:
    """A step that runs as a helper: the helper's instruction, vendor, model
    and round cap, wherever the step doesn't set its own. Its tools stay the
    step's own (a top-level step's tool loop is part of the graph)."""
    from graph.instruction_loader import get_instruction_text

    config = dict(config)
    if not (config.get("system_prompt") or "").strip():
        prompt = profile.get("prompt")
        if not prompt and profile.get("instruction_id"):
            prompt = get_instruction_text(profile["instruction_id"], profile.get("instruction_version"), customer_id)
        if prompt:
            config["system_prompt"] = prompt
    if not config.get("vendor") and profile.get("vendor"):
        config["vendor"] = profile["vendor"]
    if not config.get("model_override") and profile.get("model"):
        config["model_override"] = profile["model"]
    if config.get("max_rounds") is None and profile.get("max_iterations"):
        config["max_rounds"] = profile["max_iterations"]
    config["helper_name"] = profile["name"]
    return config


def attach_helpers(customer_id: str, node_type_map: dict, node_configs: dict) -> None:
    """Load the helpers the graph's LLM steps use. The helperIds they list go
    to the graph's Tools steps, with spawn_agent enabled; a Tools step's inline
    helpers stay (a library helper of the same name wins), and so does the
    implicit general helper until the agent has none. A step whose `helper`
    names one runs as that helper. Mutates node_configs; a graph whose steps
    use no helper is left as it is."""
    helper_ids: list[str] = []
    runs_as: dict[str, str] = {}
    for node_id, node_type in node_type_map.items():
        if node_types.NODE_KINDS.get(node_type) != node_types.LLM:
            continue
        config = node_configs.get(node_id) or {}
        helper_ids.extend(config.get("helperIds") or [])
        if isinstance(config.get("helper"), str) and config["helper"].strip():
            runs_as[node_id] = config["helper"].strip()
    if not helper_ids and not runs_as:
        return
    rows = _rows(customer_id, helper_ids + list(runs_as.values()))

    for node_id, helper_id in runs_as.items():
        if helper_id in rows:
            runs = _runs_as(_profile(rows[helper_id]), node_configs.get(node_id) or {}, customer_id)
            _set(node_type_map, node_configs, node_id, runs)

    if not helper_ids:
        return
    profiles = [_profile(rows[i]) for i in dict.fromkeys(helper_ids) if i in rows]
    for node_id, node_type in node_type_map.items():
        if node_types.NODE_KINDS.get(node_type) != node_types.TOOLS:
            continue
        config = dict(node_configs.get(node_id) or {})
        inline = [p for p in config.get("subagents") or [] if isinstance(p, dict) and p.get("name")]
        library_names = {p["name"] for p in profiles}
        config["subagents"] = profiles + [p for p in inline if p["name"] not in library_names]
        if not inline:
            config[LIBRARY_ONLY_KEY] = True
        # spawn_agent is never implicit: an unlisted Tools step (every built-in) lists it too.
        listed = config.get("tools")
        listed = all_builtin_tool_names() if listed is None else listed
        config["tools"] = listed if "spawn_agent" in listed else [*listed, "spawn_agent"]
        _set(node_type_map, node_configs, node_id, config)
