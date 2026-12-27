"""Mac-run MCP servers through Electron's MCP host:
GET /mcp/servers and POST /mcp/servers/{id}/call {"tool", "arguments", "agentName"?}."""
import logging
import time

logger = logging.getLogger(__name__)

_LIST_TTL_SEC = 10.0


class HostMcp:
    def __init__(self, host):
        self.host = host
        self._servers: dict[str, tuple[float, list]] = {}

    def servers(self, partition=None):
        """The partition's Mac-run servers (the context's when None)."""
        from ports import partition as engine_partition

        account = partition or engine_partition.current() or ""
        hit = self._servers.get(account)
        if hit is not None and time.monotonic() - hit[0] < _LIST_TTL_SEC:
            return hit[1]
        with self.host.client(timeout=10.0, partition=account or None) as client:
            response = client.get("/mcp/servers")
            response.raise_for_status()
            body = response.json()
        servers = body.get("servers") if isinstance(body, dict) else body
        servers = [s for s in servers or [] if isinstance(s, dict) and s.get("id")]
        self._servers[account] = (time.monotonic(), servers)
        return servers

    def forget(self):
        self._servers.clear()

    async def call(self, server_id, tool, arguments, *, timeout=60.0, agent=None):
        body = {"tool": tool, "arguments": arguments or {}, **({"agentName": agent} if agent else {})}
        response = await self.host.shared().post(f"/mcp/servers/{server_id}/call",
                                                 json=body,
                                                 timeout=timeout)
        response.raise_for_status()
        return response.json()
