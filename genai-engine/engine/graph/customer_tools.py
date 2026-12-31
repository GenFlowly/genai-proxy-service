"""Load a customer's declarative tool records from DynamoDB.

Sibling of graph/graph_loader.py and cached the same way and for the same
reason: a short TTL rather than process-lifetime caching, so a tool a customer
just saved takes effect without a restart, while a looping agent does not
re-read the table on every turn.

These records carry NO secrets — only a `credentialRef` naming a row in
CustomerToolCredentials — so caching them is safe and they may be logged.
Credentials are resolved separately, per request, by graph/tool_credentials.py.

Only `active` rows are ever returned. A `draft` tool is one the customer has
not yet proved with a dry run, and a `disabled` one is deliberately off; in
both cases the model must not see it.
"""
import logging
import os
import time
from typing import Optional

from graph.bounded_cache import BoundedCache
from graph_tools.providers import HttpTool, ToolDefinitionError, mcp_tools_from_record
from graph_tools.providers.host_mcp_tool import host_mcp_tools_from_record
import ports
from ports.connector_net import Via
from ports.cloud.lazy import boto3, Key

logger = logging.getLogger(__name__)

TOOLS_TABLE_NAME = os.environ.get("CUSTOMER_TOOLS_TABLE", "CustomerTools")

# Matches graph_loader's TTL: long enough to spare the table during an agent
# loop, short enough that an edit lands without a deploy. The TTL check stays
# caller-side so an expired entry survives for the stale-serve path when a
# reload fails; only the LRU bound evicts.
_CACHE_TTL_SECONDS = 60
_CACHE_MAX_SIZE = 256
_cache = BoundedCache(_CACHE_MAX_SIZE)

_dynamodb = None

def _http_tools(record: dict) -> dict:
    """The http provider: one record is exactly one tool."""
    return {record["name"]: HttpTool(record)}


# provider value -> a function turning one record into {model-facing name: tool}.
# One record may yield SEVERAL tools: an MCP server is a single connection that
# exposes many. The seam is this dict; nothing else in the graph changes when a
# provider is added.
_PROVIDERS = {
    "http": _http_tools,
    "mcp": mcp_tools_from_record,
    "host_mcp": host_mcp_tools_from_record,
}


def _get_dynamodb():
    global _dynamodb
    if _dynamodb is None:
        region = os.getenv("AWS_REGION", "us-east-1")
        _dynamodb = boto3.resource("dynamodb", region_name=region)
    return _dynamodb


def _load_records(customer_id: str) -> list[dict]:
    if (store := ports.installed("storage")) is not None:
        return [r for r in store.tool_records(customer_id) if r.get("status") == "active"]
    table = _get_dynamodb().Table(TOOLS_TABLE_NAME)
    response = table.query(
        KeyConditionExpression=Key("customerId").eq(customer_id),
        Limit=100,
    )
    records = [r for r in response.get("Items", []) if r.get("status") == "active"]
    logger.info(
        "Loaded %d active tool record(s) for customer=%s", len(records), customer_id
    )
    return records


def records_for(customer_id: str) -> list[dict]:
    """A customer's active tool records, TTL-cached.

    A load failure serves stale records when we have them and an empty list
    otherwise: losing a custom tool should degrade the answer, never fail the
    request. A host's own rows are read each time: they cost no request, and
    "ask before use" holds from the moment the person turns it on.
    """
    if not customer_id:
        return []
    if ports.installed("storage") is not None:
        try:
            return _load_records(customer_id)
        except Exception:
            logger.exception("Failed to read this host's tool records")
            return []
    now = time.monotonic()
    cached = _cache.get(customer_id)
    if cached and now - cached[0] < _CACHE_TTL_SECONDS:
        return cached[1]
    try:
        records = _load_records(customer_id)
        _cache.set(customer_id, (now, records))
        return records
    except Exception:
        logger.exception("Failed to load tool records for customer=%s", customer_id)
        return cached[1] if cached else []


def build_tools(record: dict) -> dict[str, object]:
    """Interpret one record into {model-facing name: tool}, or {} if unusable.

    A malformed record is dropped with a warning rather than raised: one bad
    tool must not take down a customer's whole agent.
    """
    if not record.get("name"):
        logger.warning("Tool record without a name — dropped")
        return {}
    provider = (record.get("provider") or "http").lower()
    builder = _PROVIDERS.get(provider)
    if builder is None:
        logger.warning(
            "Tool '%s' uses unknown provider '%s' — dropped",
            record.get("name"), provider,
        )
        return {}
    try:
        built = builder(record)
        return built if ports.installed("connector_net") is None else _through_host(provider, record, built)
    except ToolDefinitionError as e:
        logger.warning("Tool '%s' is not a valid definition — dropped (%s)",
                       record.get("name"), e)
        return {}
    except Exception:
        logger.exception("Tool '%s' could not be built — dropped", record.get("name"))
        return {}


def _through_host(provider: str, record: dict, built: dict) -> dict:
    """On a host with a connector net the engine has no network and no keys: a connector's tool is the cloud's own,
    and its requests go to the host's gateway for the connector (and the operation) they are for."""
    from items.connectors import slug_for

    if provider not in ("mcp", "http"):
        return built
    connector_id = record["name"] if provider == "mcp" else slug_for(record.get("originRef") or record["name"])
    for tool in built.values():
        tool.via = Via(connector_id=connector_id, operation=record["name"] if provider == "http" else None)
    return built


def build_tool(record: dict) -> Optional[object]:
    """One record's single tool, for providers that yield exactly one.
    Convenience over build_tools; returns None when the record is unusable."""
    built = build_tools(record)
    return built.get(record.get("name")) or (next(iter(built.values()), None))


def tools_for_customer(customer_id: str, names: set[str]) -> dict[str, object]:
    """{name: tool} for the requested names that this customer actually has.

    A record is only interpreted when it can contribute a requested name, so an
    unrelated MCP server is never connected to just because another tool ran.
    """
    if not customer_id or not names:
        return {}
    built: dict[str, object] = {}
    for record in records_for(customer_id):
        record_name = record.get("name") or ""
        # An http record owns exactly its own name; an mcp record owns the
        # "<record>_<tool>" namespace beneath it.
        relevant = record_name in names or any(
            n.startswith(f"{record_name}_") for n in names
        )
        if not relevant:
            continue
        for name, tool in build_tools(record).items():
            if name in names and name not in built:
                built[name] = tool
    return built


def invalidate(customer_id: str) -> None:
    """Drop a customer's cached records (e.g. right after they save a tool)."""
    _cache.pop(customer_id, None)
