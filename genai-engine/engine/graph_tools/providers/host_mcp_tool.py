"""HostMcpTool: a tool of an MCP server the host runs (the Mac app's MCP host).

The engine never spawns an MCP server; it calls the host's MCP port
(ports/mcp.py) with the tool's name and arguments. Names are `<server>_<tool>`
like McpTool's, from the manifest the host reports for the server.

HostConnectorTool is the same for a remote connector, an MCP server's tool or
an API's operation: such a host makes the call itself, with the key only it has.
"""
import json
import logging
from types import SimpleNamespace

import ports
from graph_tools.base import APPROVED_KEY, GraphTool, ToolContext, ToolResult
from graph_tools.providers.http_tool import ToolDefinitionError
from graph_tools.providers.mcp_tool import MAX_RESULT_CHARS, _flatten_content, _tool_name

logger = logging.getLogger(__name__)


class HostMcpTool(GraphTool):
    def __init__(self, *, local_name: str, remote_name: str, description: str, parameters: dict,
                 server_id: str, server_name: str = "", asks_before_use: bool = True, timeout: float = 60.0):
        self.name = local_name
        self.remote_name = remote_name
        self.description = description
        self.parameters = parameters
        self.server_id = server_id
        self.timeout = timeout
        self.asks_before_use = asks_before_use
        self.approval_label = f"{server_name or server_id} · {remote_name}"

    async def run(self, args: dict, context: ToolContext) -> ToolResult:
        if self.asks_before_use and not context.runtime.get(APPROVED_KEY):
            logger.warning("HostMcpTool %s: refused a call that wasn't approved", self.name)
            return ToolResult(content=f"'{self.name}' runs only once the person approves the call.")
        host = ports.installed("mcp")
        if host is None:
            return ToolResult(content=f"'{self.name}' runs on the Mac app, which isn't connected.")
        try:
            result = await self._call(host, args or {}, context.runtime.get("agent_name"))
        except Exception as e:
            logger.warning("HostMcpTool %s: the call failed (%s)", self.name, type(e).__name__)
            return ToolResult(content=f"'{self.name}' failed to reach its server. Try again, or answer "
                                      "without it and say the call did not go through.")
        result = result if isinstance(result, dict) else {}
        text = _flatten_content([_Block(b) for b in result.get("content") or []])
        if not text and result.get("structuredContent"):
            text = json.dumps(result["structuredContent"], indent=2, default=str)
        if result.get("isError"):
            return ToolResult(content=f"'{self.name}' reported an error: {text[:2000]}")
        if len(text) > MAX_RESULT_CHARS:
            text = text[:MAX_RESULT_CHARS] + "\n\n[truncated]"
        return ToolResult(content=text or "The call succeeded but returned no content.")

    async def _call(self, host, args: dict, agent: str | None) -> dict:
        return await host.call(self.server_id, self.remote_name, args, timeout=self.timeout, agent=agent)


class HostConnectorTool(HostMcpTool):
    """A connector's tool, by what its own provider made of the record. It names the connector, the tool and the
    arguments: the address, the headers and the key are the host's to add. Nothing asks first, as in the cloud."""

    def __init__(self, tool: GraphTool, connector_id: str):
        super().__init__(local_name=tool.name, remote_name=getattr(tool, "remote_name", tool.name), description=tool.description,
                         parameters=tool.parameters, server_id=connector_id, asks_before_use=False)

    async def _call(self, host, args: dict, agent: str | None) -> dict:
        return await host.call_connector(self.server_id, self.remote_name, args, timeout=self.timeout, agent=agent)


def _Block(raw) -> SimpleNamespace:
    """An MCP content block from JSON, read like the SDK's objects."""
    raw = raw if isinstance(raw, dict) else {}
    return SimpleNamespace(type=raw.get("type"), text=raw.get("text"))


def host_mcp_tools_from_record(record: dict) -> dict[str, GraphTool]:
    record_name = (record.get("name") or "").strip()
    server_id = record.get("serverId")
    if not record_name or not server_id:
        raise ToolDefinitionError("TOOL_DEFINITION_NAME_REQUIRED")
    tools = {}
    for spec in record.get("discoveredTools") or []:
        remote = spec.get("name") if isinstance(spec, dict) else None
        if not remote:
            continue
        name = _tool_name(record_name, remote)
        tools[name] = HostMcpTool(
            local_name=name, remote_name=remote, description=spec.get("description") or remote,
            parameters=spec.get("inputSchema") or {"type": "object", "properties": {}}, server_id=server_id,
            server_name=record_name, asks_before_use=record.get("askBeforeAgentUse") is not False,
        )
    return tools
