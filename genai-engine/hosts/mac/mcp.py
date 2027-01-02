"""The tools Electron calls for the engine: a Mac-run MCP server's
(POST /mcp/servers/{id}/call with {"tool", "arguments", "agentName"?}). Which
there are, and their tools, are the engine's own rows (items/mcp_servers.py).
A remote connector's call is the engine's own, through the connector gateway
(connector_net.py).
"""
from urllib.parse import quote


class HostMcp:
    def __init__(self, host):
        self.host = host

    async def call(self, server_id, tool, arguments, *, timeout=60.0, agent=None):
        body = {"tool": tool, "arguments": arguments or {}, **({"agentName": agent} if agent else {})}
        response = await self.host.shared().post(f"/mcp/servers/{quote(server_id, safe='')}/call", json=body, timeout=timeout)
        response.raise_for_status()
        return response.json()
