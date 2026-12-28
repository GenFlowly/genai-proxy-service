"""The tools Electron calls for the engine: a Mac-run MCP server's
(POST /mcp/servers/{id}/call) and a remote connector's (/mcp/connectors/{id}/call),
each with {"tool", "arguments", "agentName"?}. Which there are, and their tools,
are the engine's own rows (items/mcp_servers.py, items/connectors.py); a
connector's key is Electron's alone.
"""
from urllib.parse import quote


class HostMcp:
    def __init__(self, host):
        self.host = host

    async def call(self, server_id, tool, arguments, *, timeout=60.0, agent=None):
        return await self._call("servers", server_id, tool, arguments, timeout, agent)

    async def call_connector(self, connector_id, tool, arguments, *, timeout=60.0, agent=None):
        return await self._call("connectors", connector_id, tool, arguments, timeout, agent)

    async def _call(self, kind, target, tool, arguments, timeout, agent):
        body = {"tool": tool, "arguments": arguments or {}, **({"agentName": agent} if agent else {})}
        response = await self.host.shared().post(f"/mcp/{kind}/{quote(target, safe='')}/call", json=body, timeout=timeout)
        response.raise_for_status()
        return response.json()
