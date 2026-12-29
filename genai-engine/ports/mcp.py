"""MCP: Mac-run MCP servers and remote connectors, reached through the host.

Cloud: none; remote connectors are called directly (graph_tools/providers/
mcp_tool.py, http_tool.py). Mac: POST /mcp/servers/{id}/call and
/mcp/connectors/{id}/call on Electron's host socket. The engine never spawns a
server and never connects to one itself; which there are is in its own rows.
"""
from typing import Protocol


class McpPort(Protocol):
    async def call(self, server_id: str, tool: str, arguments: dict, *, timeout: float = 60.0,
                   agent: str | None = None) -> dict:
        """The tool's result: {"content": [...], "isError": bool, ...} as MCP returns it.
        `agent` is the name of the agent that calls, which the person is told when the host asks them."""

    async def call_connector(self, connector_id: str, tool: str, arguments: dict, *, timeout: float = 60.0,
                             agent: str | None = None) -> dict:
        """The same for a remote connector of the context's partition: an MCP server's tool or an API's operation.
        The host adds its address, its headers and its key."""
