"""Mac-run MCP servers through Electron's MCP host:
GET /mcp/servers and POST /mcp/servers/{id}/call {"tool", "arguments"}."""
import logging
import time

logger = logging.getLogger(__name__)

_LIST_TTL_SEC = 10.0


class HostMcp:
    def __init__(self, host):
        self.host = host
        self._servers: tuple[float, list] | None = None

    def servers(self):
        if self._servers is not None and time.monotonic() - self._servers[0] < _LIST_TTL_SEC:
            return self._servers[1]
        with self.host.client(timeout=10.0) as client:
            response = client.get("/mcp/servers")
            response.raise_for_status()
            body = response.json()
        servers = body.get("servers") if isinstance(body, dict) else body
        servers = [s for s in servers or [] if isinstance(s, dict) and s.get("id")]
        self._servers = (time.monotonic(), servers)
        return servers

    def forget(self):
        self._servers = None

    async def call(self, server_id, tool, arguments, *, timeout=60.0):
        response = await self.host.shared().post(f"/mcp/servers/{server_id}/call",
                                                 json={"tool": tool, "arguments": arguments or {}},
                                                 timeout=timeout)
        response.raise_for_status()
        return response.json()
