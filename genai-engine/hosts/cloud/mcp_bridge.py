"""The MCP bridge's server side: a running coding job's calls to the account's connectors.

The runner on the Mac offers a connector's tools to the coding CLI; each call comes here, and we
make it with the stored key through the same client and rules LLM Loop steps use (McpTool), so
the key and the server's URL never leave this server. The proxy checks the job, its runner and
the allowed list first; this module re-checks that the job is running, makes the call, and adds
the call to the run so the thinking panel shows it.

Only an `active` connector is callable, as for agents: a draft one hasn't passed its dry run.
"""
import asyncio
import logging
import os
import time
from datetime import datetime, timezone
from typing import Optional

import coding_jobs
from graph_tools.providers.keys import KeyAddressError, KeyRefusedError
from graph_tools.providers.http_tool import ToolDefinitionError
from graph_tools.providers.mcp_tool import McpTool, mcp_tools_from_record

logger = logging.getLogger(__name__)

TOOLS_TABLE_NAME = os.environ.get("CUSTOMER_TOOLS_TABLE", "CustomerTools")
# A call's result in its event: the panel and the audit record keep an excerpt, the CLI gets it whole.
EXCERPT_CHARS = 2000
# The most a call's result may be on its way back to the proxy, which cuts it to its own cap.
MAX_RESULT_CHARS = 1_000_000

USED, FAILED, REFUSED = "used", "failed", "refused"

# A failed call's line in the thinking panel, which shows the text as it is. The row names the
# connector and the tool already; the runner gets the coded message from the proxy.
_FAILED_TEXT = {
    "CODING_MCP_CONNECTOR_NOT_FOUND": "The connector isn't in the account any more.",
    "CODING_MCP_CONNECTOR_NOT_ACTIVE": "The connector isn't turned on.",
    "CODING_MCP_TOOL_NOT_FOUND": "The connector has no tool by that name.",
    "CODING_MCP_NOT_CONNECTED": "The connector has no key saved.",
    "CODING_MCP_KEY_NOT_FOR_ADDRESS": (
        "The connector's address is {address}, and its key isn't for that address. "
        "If the address is right, type the key again."
    ),
    "CODING_MCP_TIMEOUT": "The connector didn't answer within {seconds} seconds.",
    "CODING_MCP_UNREACHABLE": "Couldn't reach the connector.",
    "CODING_MCP_CALL_FAILED": "The call couldn't be made.",
}

_dynamodb = None


class BridgeError(Exception):
    """The call can't be made: code is a server message code the proxy answers with."""

    def __init__(self, code: str, **params):
        super().__init__(code)
        self.code = code
        self.params = {k: str(v) for k, v in params.items()}


def _table():
    global _dynamodb
    if _dynamodb is None:
        import boto3

        _dynamodb = boto3.resource("dynamodb", region_name=os.getenv("AWS_REGION", "us-east-1"))
    return _dynamodb.Table(TOOLS_TABLE_NAME)


def _record(customer_id: str, connector_id: str) -> Optional[dict]:
    """The connector's row, read fresh: a connector turned off or removed mid-job stops working at once."""
    item = _table().get_item(Key={"customerId": customer_id, "name": connector_id}, ConsistentRead=True).get("Item")
    return item if item and (item.get("provider") or "").lower() == "mcp" else None


async def _tools(customer_id: str, connector_id: str) -> dict[str, McpTool]:
    """The connector's tools by their name on its server; BridgeError when it can't be used."""
    record = await asyncio.to_thread(_record, customer_id, connector_id)
    if record is None:
        raise BridgeError("CODING_MCP_CONNECTOR_NOT_FOUND", connector=connector_id)
    if record.get("status") != "active":
        raise BridgeError("CODING_MCP_CONNECTOR_NOT_ACTIVE", connector=connector_id)
    try:
        built = mcp_tools_from_record(record)
    except ToolDefinitionError:
        logger.warning("MCP bridge: connector %s of %s is not a valid definition", connector_id, customer_id)
        raise BridgeError("CODING_MCP_CONNECTOR_NOT_ACTIVE", connector=connector_id)
    return {tool.remote_name: tool for tool in built.values() if isinstance(tool, McpTool)}


async def list_tools(customer_id: str, connectors: list[str]) -> dict:
    """The tools of the given connectors, from the manifests approved when they were connected
    (no call to any server). A connector that can't be used is listed with the reason."""
    listed, unavailable = [], []
    for connector_id in dict.fromkeys(connectors):
        try:
            tools = await _tools(customer_id, connector_id)
        except BridgeError as e:
            unavailable.append({"connector": connector_id, "code": e.code})
            continue
        listed.extend({
            "connector": connector_id,
            "name": remote_name,
            "description": tool.description,
            "inputSchema": tool.parameters,
        } for remote_name, tool in tools.items())
    return {"tools": listed, "unavailable": unavailable}


async def _credentials(customer_id: str, tool: McpTool) -> dict:
    if not tool.credential_ref:
        return {}
    from graph.tool_credentials import resolve_tool_credentials

    resolved = await asyncio.to_thread(resolve_tool_credentials, customer_id, {tool.credential_ref})
    key = resolved.get(tool.credential_ref)
    return key.values_for(tool.url, tool.templates) if key else {}


_OUTCOME_CODES = {
    "MCP_NOT_CONNECTED": "CODING_MCP_NOT_CONNECTED",
    "MCP_REQUEST_INVALID": "CODING_MCP_CALL_FAILED",
    "MCP_URL_REFUSED": "CODING_MCP_CALL_FAILED",
    "MCP_TIMEOUT": "CODING_MCP_TIMEOUT",
    "MCP_UNREACHABLE": "CODING_MCP_UNREACHABLE",
}


async def call_tool(customer_id: str, connector_id: str, tool_name: str, arguments: dict) -> dict:
    """One call with the stored key: {content, isError} when the server answered, else
    {code, params}. Never the key, nor more of the server's URL than its address."""
    try:
        tools = await _tools(customer_id, connector_id)
        tool = tools.get(tool_name)
        if tool is None:
            raise BridgeError("CODING_MCP_TOOL_NOT_FOUND", connector=connector_id, tool=tool_name)
        try:
            credentials = await _credentials(customer_id, tool)
        except KeyAddressError as e:
            logger.warning("MCP bridge: %s has no key for the address of %s", customer_id, connector_id)
            raise BridgeError(
                "CODING_MCP_KEY_NOT_FOR_ADDRESS", connector=connector_id, address=e.params["address"],
            )
        except KeyRefusedError as e:
            logger.warning("MCP bridge: %s refused the key of %s — %s", customer_id, connector_id, e.code)
            raise BridgeError("CODING_MCP_CALL_FAILED", connector=connector_id, tool=tool_name)
        except Exception:
            logger.exception("MCP bridge: credential lookup failed for %s", customer_id)
            raise BridgeError("CODING_MCP_NOT_CONNECTED", connector=connector_id)
    except BridgeError as e:
        return {"code": e.code, "params": e.params}
    outcome = await tool.call(arguments, credentials, customer_id=customer_id)
    if outcome.code:
        code = _OUTCOME_CODES.get(outcome.code, "CODING_MCP_CALL_FAILED")
        params = {"connector": connector_id, "tool": tool_name}
        if code == "CODING_MCP_TIMEOUT":
            params["seconds"] = str(int(tool.timeout))
        return {"code": code, "params": params}
    return {"content": outcome.text[:MAX_RESULT_CHARS], "isError": outcome.is_error, "chars": len(outcome.text)}


def call_event(seq: float, server: str, tool_name: str, status: str, duration_ms: int, text: str) -> dict:
    """The call as a coding event, for the run: the thinking panel shows it as one MCP tool line,
    numbered after the runner's last event so it sits where it happened."""
    return {
        "seq": seq,
        "at": datetime.now(timezone.utc).isoformat(),
        "type": "tool",
        "tool": f"mcp__{server}__{tool_name}",
        "status": status,
        "durationMs": duration_ms,
        "text": text[:EXCERPT_CHARS],
    }


async def bridge_call(customer_id: str, runner_id: str, job_id: str, *, connector: str, server: str,
                      tool: str, arguments: dict, seq: float, refused_code: Optional[str] = None) -> dict:
    """A running job's call: made (or, with refused_code, recorded as refused), and added to the run.
    Raises coding_jobs.JobNotFound / JobNotRunning like the runner's other calls."""
    job = await coding_jobs.get_job(customer_id, job_id, runner_id)
    if job is None:
        raise coding_jobs.JobNotFound(job_id)
    if job["status"] != coding_jobs.RUNNING:
        raise coding_jobs.JobNotRunning(job["status"])
    started = time.monotonic()
    if refused_code:
        reply = {"code": refused_code, "params": {"connector": connector, "tool": tool}}
    else:
        reply = await call_tool(customer_id, connector, tool, arguments or {})
    duration_ms = int((time.monotonic() - started) * 1000)
    if refused_code:
        status, text = REFUSED, ""
    elif "code" in reply:
        status = FAILED
        text = _FAILED_TEXT.get(reply["code"], _FAILED_TEXT["CODING_MCP_CALL_FAILED"]).format(**reply.get("params", {}))
    else:
        status, text = (FAILED if reply["isError"] else USED), reply["content"]
    event = call_event(seq, server or connector, tool, status, duration_ms, text)
    await coding_jobs.publish_events(coding_jobs.job_view(job), [event])
    logger.info("MCP bridge: job %s called %s/%s -> %s in %d ms", job_id, connector, tool, status, duration_ms)
    return {**reply, "durationMs": duration_ms, "event": event}
