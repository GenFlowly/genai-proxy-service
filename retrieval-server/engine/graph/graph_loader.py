import logging
import os
import time
from typing import Optional

from encoding_library.observability import count
from graph import node_types
from graph.bounded_cache import BoundedCache
import ports
from ports.cloud.lazy import boto3, Attr, Key

logger = logging.getLogger(__name__)

_dynamodb = None

# Owner id of the admin-published default graph. Customers without an own
# default graph fall back to it; their first edit forks it server-side into a
# customer-owned copy (handled by the Kotlin proxy server).
SYSTEM_GRAPH_OWNER = "System"

# Every run reads its agent's graph row (version 0) with a strongly consistent
# read. A Commit, or any other change to the live agent, rewrites that row, so
# the next run always sees it. The steps (CustomerGraphNodes) are cached with
# the row they were loaded with, and are reused while the row is unchanged and
# younger than _CACHE_TTL_SECONDS. The TTL only bounds writes that change a step
# row alone (admin migrations), which no row read sees.
# Which graph is an owner's default is cached for the TTL too:
# "default#<owner>" -> graph id or None. A cached default whose fresh row is no
# longer its owner's default is looked up again at once.
# The TTL check stays caller-side (not in BoundedCache) so an expired entry
# survives for the stale-serve path when a read fails; only the LRU bound evicts.
_CACHE_TTL_SECONDS = 60
_CACHE_MAX_SIZE = 128
_graph_cache = BoundedCache(_CACHE_MAX_SIZE)


def _get_dynamodb():
    global _dynamodb
    if _dynamodb is None:
        region = os.getenv("AWS_REGION", "us-east-1")
        _dynamodb = boto3.resource("dynamodb", region_name=region)
    return _dynamodb


def _graph_key(graph_id: str) -> str:
    return f"graph#{graph_id}"


def _default_key(owner_id: str) -> str:
    return f"default#{owner_id}"


def _fresh(entry) -> bool:
    return entry is not None and time.monotonic() - entry[0] < _CACHE_TTL_SECONDS


def _read_graph_row(graph_id: str) -> Optional[dict]:
    """The graph's live row (version 0), strongly consistent: the one read
    every run makes."""
    return (
        _get_dynamodb().Table("CustomerGraphs")
        .get_item(Key={"graphId": graph_id, "version": 0}, ConsistentRead=True)
        .get("Item")
    )


def _load_nodes(db, node_ids: list) -> list[dict]:
    """BatchGet v=0 for all nodes — single round trip; soft-deleted filtered."""
    batch_response = db.batch_get_item(
        RequestItems={
            "CustomerGraphNodes": {
                "Keys": [
                    {"nodeId": nid, "version": 0}
                    for nid in node_ids
                ],
                "ConsistentRead": True,
            }
        }
    )
    nodes = batch_response.get("Responses", {}).get("CustomerGraphNodes", [])
    return [n for n in nodes if "deletedAt" not in n]


def _graph_of_row(row: Optional[dict]) -> Optional[tuple[dict, list[dict]]]:
    """(row, its steps) for a live graph row: the cached steps while the row is
    the one they were loaded with, else loaded now. None for a missing or
    deleted graph, or one without steps."""
    if not row or "deletedAt" in row:
        return None
    key = _graph_key(row["graphId"])
    cached = _graph_cache.get(key)
    if _fresh(cached) and cached[1][0] == row:
        return cached[1]
    node_ids = row.get("nodeIds", [])
    if not node_ids:
        logger.warning("Graph %s has no nodeIds", row["graphId"])
        return None
    result = (row, _load_nodes(_get_dynamodb(), node_ids))
    _graph_cache.set(key, (time.monotonic(), result))
    logger.info("Loaded graph=%s v%s with %d nodes", row["graphId"], row.get("latestVersion"), len(result[1]))
    return result


def _stale(key: str, error_of: str):
    """What the cache still holds under [key] after a failed read: served
    rather than failing the request, and counted so a DynamoDB outage papered
    over by the cache still alarms."""
    logger.exception("Failed to load graph for %s", error_of)
    count("graph_stale_serve_total")
    cached = _graph_cache.get(key)
    return cached[1] if cached else None


def _query_default_graph_id(owner_id: str) -> Optional[str]:
    """The id of [owner_id]'s default graph, from the sparse customerIdIndex GSI
    (only v=0 items carry customerId, so every result is a live row)."""
    response = _get_dynamodb().Table("CustomerGraphs").query(
        IndexName="customerIdIndex",
        KeyConditionExpression=Key("customerId").eq(owner_id),
        FilterExpression=Attr("isDefault").eq(True) & Attr("deletedAt").not_exists(),
        Limit=20,
    )
    items = response.get("Items", [])
    return items[0].get("graphId") if items else None


def _default_graph_id(owner_id: str, refresh: bool = False) -> Optional[str]:
    key = _default_key(owner_id)
    cached = _graph_cache.get(key)
    if not refresh and _fresh(cached):
        return cached[1]
    graph_id = _query_default_graph_id(owner_id)
    _graph_cache.set(key, (time.monotonic(), graph_id))
    return graph_id


def _is_default_of(row: Optional[dict], owner_id: str) -> bool:
    return bool(row) and "deletedAt" not in row and row.get("isDefault") is True \
        and row.get("customerId") == owner_id


def _default_graph(owner_id: str) -> Optional[tuple[dict, list[dict]]]:
    """An owner's default graph and its steps, or None when it has none."""
    graph_id = _default_graph_id(owner_id)
    if graph_id is None:
        return None
    row = _read_graph_row(graph_id)
    if not _is_default_of(row, owner_id):
        # Another graph became the default, or this one was deleted.
        graph_id = _default_graph_id(owner_id, refresh=True)
        row = _read_graph_row(graph_id) if graph_id else None
    return _graph_of_row(row)


def get_graph_and_nodes_by_id(graph_id: str) -> Optional[tuple[dict, list[dict]]]:
    """
    A specific graph by id (any owner — used to execute request agents through
    the LangGraph runtime), as it is live now: see the cache notes above.
    """
    if (store := ports.installed("storage")) is not None:
        return store.graph_by_id(graph_id)
    try:
        return _graph_of_row(_read_graph_row(graph_id))
    except Exception:
        return _stale(_graph_key(graph_id), f"graph={graph_id}")


def _get_default_graph(owner_id: str) -> Optional[tuple[dict, list[dict]]]:
    try:
        return _default_graph(owner_id)
    except Exception:
        cached = _graph_cache.get(_default_key(owner_id))
        graph_id = cached[1] if cached else None
        return _stale(_graph_key(graph_id), f"owner={owner_id}") if graph_id else None


def _has_coding_step(nodes: list[dict]) -> bool:
    return any(node_types.NODE_KINDS.get(n.get("nodeType")) == node_types.CODING for n in nodes)


def get_default_graph_and_nodes(customer_id: str) -> Optional[tuple[dict, list[dict]]]:
    """
    The graph to run for a customer: their own default graph when they have
    one, otherwise the System-published default graph. Returns
    (graph_record, nodes) or None when neither exists (caller falls back to
    the direct single-LLM pipeline).

    An own default with a Coding agent step is a Code agent, which belongs to
    Build, never to a chat: the System default runs instead.
    """
    if (store := ports.installed("storage")) is not None:
        return store.default_graph(customer_id)
    own = _get_default_graph(customer_id)
    if own is not None and not _has_coding_step(own[1]):
        return own
    if own is not None:
        logger.info("Default graph=%s of customer=%s has a coding step; running the System default",
                    own[0].get("graphId"), customer_id)
    return _get_default_graph(SYSTEM_GRAPH_OWNER)


def invalidate_cache(customer_id: str) -> None:
    """Forget which graph is [customer_id]'s default, so the next request looks it up."""
    _graph_cache.pop(_default_key(customer_id), None)
