"""A coding run's call of a connector the account holds (UA-963): Electron's MCP bridge names the
partition, the connector, the tool and its arguments (POST /engine/partitions/{id}/connectors/{id}/call),
and the call is the engine's own, made as a Chat agent's is: the tools bound from this partition's own
rows (only a server's approved tools, only active operations), the key resolved as for a run, every
request through the connector gateway with the run's call ticket.

The answer is the outcome whole, for the bridge to cap: {"text", "isError", "code"}. An MCP server's
answer is McpTool.call's text uncut, or the words McpTool.run has for a call that got no answer
(`code` names it); an operation's is what HttpTool.run gives the model.
"""
import asyncio
import logging
from typing import Optional

from graph_tools.base import ToolContext
from graph_tools.providers.http_tool import HttpTool
from graph_tools.providers.keys import KeyRefusedError
from graph_tools.providers.mcp_tool import McpTool
from hosts.mac import connector_net
from ports import partition as engine_partition

logger = logging.getLogger(__name__)


class NotFound(LookupError):
    def __init__(self, code: str):
        super().__init__(code)
        self.code = code


def _tools_of(account_id: str, connector_id: str) -> dict[str, object]:
    """{the gateway's name of the tool: tool} of the connector, from the partition's own rows."""
    from graph.customer_tools import build_tools, records_for

    found: dict[str, object] = {}
    for record in records_for(account_id):
        for tool in build_tools(record).values():
            via = getattr(tool, "via", None)
            if via is None or via.connector_id != connector_id:
                continue
            name = tool.remote_name if isinstance(tool, McpTool) else via.operation
            found.setdefault(name, tool)
    return found


async def call(account_id: str, connector_id: str, tool_name: str, arguments: dict, ticket: Optional[str]) -> dict:
    from graph.tool_credentials import resolve_tool_credentials, secrets_accessor

    with engine_partition.use(account_id):
        token = connector_net.TICKET.set(ticket)
        try:
            tools = await asyncio.to_thread(_tools_of, account_id, connector_id)
            if not tools:
                raise NotFound("CONNECTOR_NOT_FOUND")
            tool = tools.get(tool_name)
            if tool is None:
                raise NotFound("CONNECTOR_TOOL_NOT_FOUND")
            resolved = {}
            if tool.credential_ref:
                resolved = await asyncio.to_thread(resolve_tool_credentials, account_id, {tool.credential_ref})
            context = ToolContext(customer_id=account_id, store=None, secrets=secrets_accessor(resolved))
            if isinstance(tool, HttpTool):
                result = await tool.run(arguments, context)
                return {"text": result.content, "isError": False, "code": None}
            return await _mcp(tool, arguments, context)
        finally:
            connector_net.TICKET.reset(token)


async def _mcp(tool: McpTool, arguments: dict, context: ToolContext) -> dict:
    try:
        credentials = context.secrets(tool.credential_ref, tool.url, tool.templates) if tool.credential_ref else {}
    except KeyRefusedError as e:
        logger.warning("Connector call: %s refused its key (%s)", tool.name, e.code)
        return {"text": f"'{tool.name}' could not be called: {e}", "isError": True, "code": e.code}
    outcome = await tool.call(arguments, credentials, customer_id=context.customer_id, via=tool.via_for(context))
    if outcome.code:
        return {"text": tool.words_for(outcome), "isError": True, "code": outcome.code}
    return {"text": outcome.text, "isError": outcome.is_error, "code": None}
