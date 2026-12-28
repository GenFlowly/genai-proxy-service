"""No Mac-run MCP servers in the cloud: remote connectors are called directly
(graph_tools/providers/mcp_tool.py)."""


class NoMcpHost:
    def servers(self, partition=None):
        return []

    async def call(self, server_id, tool, arguments, *, timeout=60.0, agent=None):
        raise LookupError(f"no MCP host serves {server_id!r} in the cloud")
