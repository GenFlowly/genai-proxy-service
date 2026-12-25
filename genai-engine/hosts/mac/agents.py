"""Agents the sidecar runs that Electron holds: the bundled Code agents
(desktop-app/resources/agents) and, until the item layer keeps them here, the
Code agents made on this Mac. GET /agents/{graphId} on the host socket, signed
for the run's partition, answers {"graph": <record>, "nodes": [...]} in the
CustomerGraphs shape, or 404."""
import logging
from typing import Optional
from urllib.parse import quote

logger = logging.getLogger(__name__)

TIMEOUT_SEC = 5.0


def from_host(graph_id: str) -> Optional[tuple[dict, list]]:
    from ports import partition

    from hosts.mac import hostclient

    account = partition.current()
    if not account or not graph_id:
        return None
    try:
        with hostclient.host().client(timeout=TIMEOUT_SEC, partition=account) as client:
            response = client.get(f"/agents/{quote(graph_id, safe='')}")
    except Exception as e:
        logger.warning("The host's agent could not be read (%s)", type(e).__name__)
        return None
    if response.status_code != 200:
        return None
    body = response.json()
    graph, nodes = body.get("graph"), body.get("nodes")
    if not isinstance(graph, dict) or not isinstance(nodes, list):
        return None
    return graph, nodes
