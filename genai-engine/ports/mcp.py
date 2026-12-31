"""MCP: Mac-run MCP servers, reached through the host.

Cloud: none. Mac: POST /mcp/servers/{id}/call on Electron's host socket. The
engine never spawns a server; which there are is in its own rows. A remote
connector is called by the engine's own tools (mcp_tool.py, http_tool.py),
through the connector net (ports/connector_net.py) on a host that has one.
"""
from typing import Protocol


class McpPort(Protocol):
    async def call(self, server_id: str, tool: str, arguments: dict, *, timeout: float = 60.0,
                   agent: str | None = None) -> dict:
        """The tool's result: {"content": [...], "isError": bool, ...} as MCP returns it.
        `agent` is the name of the agent that calls, which the person is told when the host asks them."""
