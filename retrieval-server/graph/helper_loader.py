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

import boto3

from graph import node_types
from graph.tools_runtime import all_builtin_tool_names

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


def load_helpers(customer_id: str, helper_ids: list[str]) -> list[dict]:
    """Profiles for the helper_ids this account can use, in the given order.
    An id that is neither the account's nor a built-in is skipped."""
    ids = list(dict.fromkeys(i for i in helper_ids if i))
    if not ids:
        return []
    keys = [{"customerId": owner, "helperId": i} for i in ids for owner in {customer_id, SYSTEM_OWNER}]
    rows: dict[tuple[str, str], dict] = {}
    request = {HELPERS_TABLE: {"Keys": keys}}
    while request:
        response = _get_dynamodb().batch_get_item(RequestItems=request)
        for row in response.get("Responses", {}).get(HELPERS_TABLE, []):
            rows[(row["customerId"], row["helperId"])] = row
        request = response.get("UnprocessedKeys") or None
    profiles = []
    for helper_id in ids:
        row = rows.get((customer_id, helper_id)) or rows.get((SYSTEM_OWNER, helper_id))
        if row is None:
            logger.warning("Helper %s is not in customer %s's library — skipped", helper_id, customer_id)
            continue
        profiles.append(_profile(row))
    return profiles


def attach_helpers(customer_id: str, node_type_map: dict, node_configs: dict) -> None:
    """Load the helpers the graph's LLM steps list and give them to its Tools
    steps, with spawn_agent enabled. A Tools step's inline helpers stay (a
    library helper of the same name wins), and so does the implicit general
    helper until the agent has none. Mutates node_configs; a graph whose steps
    list no helperIds is left as it is."""
    helper_ids: list[str] = []
    for node_id, node_type in node_type_map.items():
        if node_types.NODE_KINDS.get(node_type) == node_types.LLM:
            helper_ids.extend((node_configs.get(node_id) or {}).get("helperIds") or [])
    if not helper_ids:
        return
    profiles = load_helpers(customer_id, helper_ids)
    for node_id, node_type in node_type_map.items():
        if node_types.NODE_KINDS.get(node_type) != node_types.TOOLS:
            continue
        original = node_configs.get(node_id)
        config = dict(original or {})
        inline = [p for p in config.get("subagents") or [] if isinstance(p, dict) and p.get("name")]
        library_names = {p["name"] for p in profiles}
        config["subagents"] = profiles + [p for p in inline if p["name"] not in library_names]
        if not inline:
            config[LIBRARY_ONLY_KEY] = True
        # spawn_agent is never implicit: an unlisted Tools step (every built-in) lists it too.
        listed = config.get("tools")
        listed = all_builtin_tool_names() if listed is None else listed
        config["tools"] = listed if "spawn_agent" in listed else [*listed, "spawn_agent"]
        node_configs[node_id] = config
        if node_configs.get(node_type) is original:
            node_configs[node_type] = config
