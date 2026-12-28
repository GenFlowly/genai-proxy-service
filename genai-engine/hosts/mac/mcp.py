"""Mac-run MCP servers through Electron's MCP host:
POST /mcp/servers/{id}/call {"tool", "arguments", "agentName"?}. Which servers
there are, and their tools, are the engine's own rows (items/mcp_servers.py)."""


class HostMcp:
    def __init__(self, host):
        self.host = host

    async def call(self, server_id, tool, arguments, *, timeout=60.0, agent=None):
        body = {"tool": tool, "arguments": arguments or {}, **({"agentName": agent} if agent else {})}
        response = await self.host.shared().post(f"/mcp/servers/{server_id}/call",
                                                 json=body,
                                                 timeout=timeout)
        response.raise_for_status()
        return response.json()
