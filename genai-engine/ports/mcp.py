"""MCP: Mac-run MCP servers, reached through the host's MCP host.

Cloud: none; remote connectors are called directly (graph_tools/providers/
mcp_tool.py). Mac: GET /mcp/servers and POST /mcp/servers/{id}/call on
Electron's host socket; the engine never spawns a server itself.
"""
from typing import Protocol


class McpPort(Protocol):
    def servers(self, partition: str | None = None) -> list[dict]:
        """[{"id", "name", "tools": [{"name", "description", "inputSchema"}]}] for the
        partition (the context's when None)."""

    async def call(self, server_id: str, tool: str, arguments: dict, *, timeout: float = 60.0,
                   agent: str | None = None) -> dict:
        """The tool's result: {"content": [...], "isError": bool, ...} as MCP returns it.
        `agent` is the name of the agent that calls, which the person is told when the host asks them."""
