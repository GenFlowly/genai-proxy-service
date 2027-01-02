"""Connector net: how a connector's call, an MCP discovery and a spec fetch reach their server.

Cloud: none installed. McpTool, HttpTool and the discovery (engine/connectors_discovery.py) connect
through safe_client: validate_url, mcp_tool.mcp_http_client, safe_client.request. Mac
(hosts/mac/connector_net.py): the sidecar has no network, so every request goes to Electron's
connector gateway on the host socket, named by `Via` (a saved connector and its operation, or a
draft the page started). The gateway takes the destination, the headers and the key from what
it holds, never from the request; the real URL stays on the tool for key_address, values_for
and the logs.
"""
from dataclasses import dataclass
from typing import Optional, Protocol


@dataclass(frozen=True)
class Via:
    """What the gateway sends a request for. `connector_id` (with `operation` for an API's
    operation) is a saved connector; `draft` is a discovery or a preview the page started.
    `agent` is the name of the agent that calls, for the person's question."""

    connector_id: Optional[str] = None
    operation: Optional[str] = None
    draft: Optional[str] = None
    agent: Optional[str] = None


class ConnectorNet(Protocol):
    async def check(self, via: Optional[Via], url: str, *, customer_id: str) -> None:
        """Whether `url` may be called now. Raises UnsafeRequestError before anything is sent."""

    def mcp_client(self, via: Optional[Via], url: str, headers: Optional[dict]):
        """The httpx2 AsyncClient one MCP session to `url` uses. Raises UnsafeRequestError."""

    async def request(self, via: Optional[Via], method: str, url: str, *, headers: dict, json_body,
                      form_body: Optional[dict], timeout: float, max_bytes: int):
        """One request of an API operation, as safe_client.request makes it: a safe_client.HttpResponse.
        `url` has the query parameters in it, and `headers` are sanitized already. Raises
        UnsafeRequestError before anything is sent."""

    async def fetch_spec(self, via: Optional[Via], url: str, *, max_bytes: int, timeout: float):
        """The spec document at `url`, no key: a safe_client.HttpResponse, truncated past `max_bytes`."""


def passing(via: Optional[Via]) -> dict:
    """The keyword a call takes `via` by, none without one: a cloud call is made as before."""
    return {} if via is None else {"via": via}
