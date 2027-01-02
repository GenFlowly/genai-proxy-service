"""McpTool: tools exposed by a Model Context Protocol server.

One record is one SERVER, which exposes many tools, so this provider expands a
record into several GraphTools named `<record>_<tool>`. That namespacing is not
cosmetic: two servers may both expose `search`, and the model must be able to
tell them apart.

Two decisions shape everything here.

**Binding reads a pinned manifest; it never calls the server.**
The tools a server offers are captured when the customer CONNECTS it and stored
on the record as `discoveredTools`. Binding is then a dict read. Discovering at
bind time instead would put a network round trip on the critical path of every
request, and would let a server silently change what its tools claim to do
between one turn and the next. Since a tool's `description` is text we place
directly into the model's context, a server that can rewrite it at will can
steer the agent — prompt injection through a channel the customer never sees.
Pinning means a changed manifest is a change the customer re-approves, not one
that lands mid-conversation.

**Anything the server says about itself is data, never instruction.**
MCP servers may return `instructions` at initialization. That text is discarded
here rather than merged into any prompt: it is a third party writing into our
system prompt. Tool RESULTS are likewise just tool results, exactly as an HTTP
tool's response body is.

This talks to the `mcp` SDK directly rather than through langchain-mcp-adapters.
We already have our own tool contract, so the adapter would only add a layer —
and it currently pins `mcp<2.0.0` while the SDK is on 2.x, where the transport
entry point was renamed. Depending on the SDK we actually use keeps us current.
"""
import asyncio
import dataclasses
import json
import logging
from contextlib import asynccontextmanager
from dataclasses import dataclass
from typing import Any

import ports
from content_logging import describe_error
from graph_tools.base import GraphTool, ToolContext, ToolResult
from graph_tools.providers.keys import KeyRefusedError, key_address, render_headers, secret_values
from graph_tools.providers.http_tool import ToolDefinitionError, as_dict, key_name
from graph_tools.providers.safe_client import (
    UnsafeRequestError,
    beside_the_loop,
    pinned_transport,
    redact,
    redact_all,
    sanitize_headers,
    validate_url,
    validated_destination,
)
from graph_tools.providers.template import (
    TemplateError,
    has_placeholder,
)
from ports.connector_net import Via, passing

logger = logging.getLogger(__name__)

DEFAULT_TIMEOUT_SECONDS = 30.0
MAX_RESULT_CHARS = 16000

# The separator between a record's name and a server-side tool name. Underscore
# keeps the result inside the [a-z0-9_] alphabet every vendor accepts.
NAME_SEPARATOR = "_"


@dataclass
class McpCallOutcome:
    """What one call to the server came to, before anyone words it.

    code is None when the server answered (is_error says whether its answer was
    an error); otherwise the call never got an answer and code says why:
    MCP_NOT_CONNECTED, MCP_REQUEST_INVALID, MCP_URL_REFUSED, MCP_TIMEOUT or
    MCP_UNREACHABLE. text is the answer, or the detail of a refusal.
    """
    text: str = ""
    code: str | None = None
    is_error: bool = False


def _is_timeout(error: BaseException) -> bool:
    if isinstance(error, (asyncio.TimeoutError, TimeoutError)):
        return True
    if "timeout" in type(error).__name__.lower():
        return True
    return "timed out" in str(getattr(getattr(error, "error", None), "message", "") or error).lower()


def _flatten_content(content: Any) -> str:
    """Render an MCP result's content blocks as text for the model.

    Non-text blocks are named rather than dropped silently, so a model that
    receives an image does not think the call returned nothing.
    """
    if content is None:
        return ""
    if isinstance(content, str):
        return content
    parts: list[str] = []
    for block in content if isinstance(content, (list, tuple)) else [content]:
        text = getattr(block, "text", None)
        if text is not None:
            parts.append(str(text))
            continue
        kind = getattr(block, "type", None) or type(block).__name__
        parts.append(f"[{kind} content omitted]")
    return "\n".join(p for p in parts if p)


class McpTool(GraphTool):
    """One tool on one MCP server, bound from that server's pinned manifest."""

    def __init__(
        self,
        *,
        local_name: str,
        remote_name: str,
        description: str,
        parameters: dict,
        url: str,
        header_templates: dict | None = None,
        credential_ref: str | None = None,
        timeout: float = DEFAULT_TIMEOUT_SECONDS,
    ):
        self.name = local_name
        self.remote_name = remote_name
        self.description = description
        self.parameters = parameters
        self.url = url
        self.header_templates = header_templates or {}
        self.credential_ref = credential_ref or None
        self.timeout = timeout
        # What a host with a connector net (ports/connector_net.py) sends the call for; None in the cloud.
        self.via: Via | None = None

    @property
    def templates(self) -> dict:
        """What the request is rendered from, for StoredKey.values_for to see where a key would stand."""
        return {"url": self.url, "headers": self.header_templates}

    async def run(self, args: dict, context: ToolContext) -> ToolResult:
        try:
            credentials = context.secrets(self.credential_ref, self.url, self.templates) if self.credential_ref else {}
        except KeyRefusedError as e:
            logger.warning("McpTool %s: refused its key for %s — %s", self.name, key_address(self.url), e.code)
            return ToolResult(content=f"'{self.name}' could not be called: {e}")
        outcome = await self.call(args, credentials, customer_id=context.customer_id, via=self.via_for(context))
        if outcome.code:
            return ToolResult(content=self.words_for(outcome))
        if outcome.is_error:
            return ToolResult(content=f"'{self.name}' reported an error: {outcome.text[:2000]}")
        text = outcome.text
        if len(text) > MAX_RESULT_CHARS:
            text = text[:MAX_RESULT_CHARS] + "\n\n[truncated]"
        return ToolResult(content=text or "The call succeeded but returned no content.")

    def via_for(self, context: ToolContext) -> Via | None:
        """`via` with the name of the agent that calls, None where there is none."""
        if self.via is None:
            return None
        return dataclasses.replace(self.via, agent=(context.runtime or {}).get("agent_name") or None)

    def words_for(self, outcome: McpCallOutcome) -> str:
        """What the model is told of a call that got no answer (outcome.code is set)."""
        if outcome.code == "MCP_NOT_CONNECTED":
            return (
                f"'{self.name}' is not connected yet — no credentials are stored for it. "
                "Tell the user to connect it in Settings, then try again."
            )
        if outcome.code == "MCP_REQUEST_INVALID":
            return f"Could not build the request for '{self.name}': {outcome.text}"
        if outcome.code == "MCP_URL_REFUSED":
            return f"'{self.name}' could not be called: {outcome.text}"
        return (
            f"'{self.name}' failed to reach its server. Try again, or answer "
            "without it and say the call did not go through."
        )

    async def call(self, args: dict, credentials: dict | None, customer_id: str = "", *,
                   via: Via | None = None) -> McpCallOutcome:
        """One call to the server with the customer's stored credentials, within this
        tool's timeout. The result's text is whole, but for the values the call was made with:
        callers cap it for their reader. `via` is self.via's stand-in for this call."""
        via = via or self.via
        if self.credential_ref and not credentials:
            return McpCallOutcome(code="MCP_NOT_CONNECTED")

        try:
            headers = render_headers(self.header_templates, args or {}, credentials or {})
        except TemplateError as e:
            return McpCallOutcome(code="MCP_REQUEST_INVALID", text=str(e))

        # Same destination rules as the HTTP tier: https, and never an address
        # on our own network.
        net = ports.installed("connector_net")
        try:
            if net is None:
                await beside_the_loop(validate_url, self.url, customer_id=customer_id)
            else:
                await net.check(via, self.url, customer_id=customer_id)
        except UnsafeRequestError as e:
            logger.warning("McpTool %s: refused — %s", self.name, e)
            return McpCallOutcome(code="MCP_URL_REFUSED", text=str(e))
        except Exception as e:
            if net is None:
                raise
            logger.error("McpTool %s: the host didn't check the server — %s", self.name, describe_error(e))
            return McpCallOutcome(code="MCP_UNREACHABLE")

        logger.info(
            "McpTool %s: customer=%s calling %s on %s",
            self.name, customer_id, self.remote_name, key_address(self.url),
        )
        secrets = secret_values(credentials)
        try:
            result = await asyncio.wait_for(self._call(headers, args or {}, customer_id, **passing(via)), timeout=self.timeout)
        except UnsafeRequestError as e:
            logger.warning("McpTool %s: refused at connect — %s", self.name, e)
            return McpCallOutcome(code="MCP_URL_REFUSED", text=str(e))
        except Exception as e:
            # An upstream error can quote the credential, and what was sent, back at us.
            logger.error("McpTool %s: failed — %s", self.name, describe_error(e))
            return McpCallOutcome(code="MCP_TIMEOUT" if _is_timeout(e) else "MCP_UNREACHABLE")

        text = redact(_flatten_content(getattr(result, "content", None)), secrets)
        if getattr(result, "is_error", False):
            return McpCallOutcome(text=text, is_error=True)
        if not text:
            structured = getattr(result, "structured_content", None)
            if structured:
                text = json.dumps(redact_all(structured, secrets), indent=2, default=str)
        return McpCallOutcome(text=text)

    async def _call(self, headers: dict, args: dict, customer_id: str, via: Via | None = None):
        """One request-scoped connection.

        A connection per call rather than a pooled session: the durable runtime
        can resume a run hours later in a different process, so there is no
        session worth keeping, and a long-lived connection per customer per
        server would be state this process must not own.
        """
        async with mcp_session(self.url, headers, self.timeout, customer_id=customer_id, **passing(via)) as client:
            return await client.call_tool(self.remote_name, args)


def mcp_http_client(url: str, headers: dict | None):
    """The httpx2 client for one MCP connection to `url`. The URL is validated
    now (https, every address public) and the client connects only to the
    addresses that check approved, never follows a redirect, ignores proxy
    environment variables and sends no header that isn't a connector's to set.
    Raises UnsafeRequestError before anything is sent."""
    import httpx2
    from mcp.shared._httpx_utils import MCP_DEFAULT_SSE_READ_TIMEOUT, MCP_DEFAULT_TIMEOUT

    destination = validated_destination(url)
    return httpx2.AsyncClient(
        headers=sanitize_headers(headers or {}) or None,
        timeout=httpx2.Timeout(MCP_DEFAULT_TIMEOUT, read=MCP_DEFAULT_SSE_READ_TIMEOUT),
        follow_redirects=False,
        trust_env=False,
        transport=pinned_transport(httpx2, destination),
    )


@asynccontextmanager
async def mcp_session(url: str, headers: dict | None, read_timeout: float, *, customer_id: str, via: Via | None = None):
    """A connected MCP Client for `url` over mcp_http_client, or over the host's connector net
    for `via` where it has one. No sampling callback, no roots, no elicitation: the server gets
    no way to call back into us or to read anything it was not asked for."""
    from mcp import Client
    from mcp.client.streamable_http import streamable_http_client

    net = ports.installed("connector_net")
    if net is None:
        http_client = await beside_the_loop(mcp_http_client, url, headers, customer_id=customer_id)
    else:
        http_client = net.mcp_client(via, url, headers)
    async with http_client:
        transport = streamable_http_client(url, http_client=http_client)
        async with Client(transport, read_timeout_seconds=read_timeout) as client:
            yield client


def _tool_name(record_name: str, remote_name: str) -> str:
    cleaned = "".join(c if c.isalnum() or c == "_" else "_" for c in remote_name).strip("_")
    return f"{record_name}{NAME_SEPARATOR}{cleaned}".lower()[:64]


def mcp_tools_from_record(record: dict) -> dict[str, GraphTool]:
    """Expand one MCP server record into {model-facing name: tool}.

    Reads the manifest pinned on the record. A record with no pinned manifest
    yields nothing: it has been connected but not yet approved, and guessing
    would mean calling the server during a request.
    """
    record_name = (record.get("name") or "").strip()
    if not record_name:
        raise ToolDefinitionError("TOOL_DEFINITION_NAME_REQUIRED")

    request = as_dict(record.get("request"), "request")
    url = (request.get("url") or "").strip()
    if not url:
        raise ToolDefinitionError("TOOL_DEFINITION_MCP_URL_MISSING", name=record_name)
    if not url.startswith("https://"):
        raise ToolDefinitionError("TOOL_DEFINITION_MCP_URL_NOT_HTTPS", name=record_name)
    if has_placeholder(url):
        raise ToolDefinitionError("TOOL_DEFINITION_MCP_URL_TEMPLATED", name=record_name)

    headers = request.get("headers") or {}
    credential_ref = key_name(record.get("credentialRef"))
    try:
        timeout = float(request.get("timeoutSeconds") or DEFAULT_TIMEOUT_SECONDS)
    except (TypeError, ValueError):
        timeout = DEFAULT_TIMEOUT_SECONDS
    timeout = max(1.0, min(timeout, 120.0))

    discovered = record.get("discoveredTools")
    if isinstance(discovered, str):
        try:
            discovered = json.loads(discovered)
        except json.JSONDecodeError as e:
            raise ToolDefinitionError("TOOL_DEFINITION_MCP_MANIFEST_MALFORMED", name=record_name) from e
    if not discovered:
        logger.warning(
            "MCP record '%s' has no pinned manifest — connect and approve it before use",
            record_name,
        )
        return {}
    if not isinstance(discovered, list):
        raise ToolDefinitionError("TOOL_DEFINITION_MCP_MANIFEST_NOT_A_LIST", name=record_name)

    built: dict[str, GraphTool] = {}
    for entry in discovered:
        if not isinstance(entry, dict):
            continue
        remote_name = (entry.get("name") or "").strip()
        if not remote_name:
            continue
        schema = entry.get("inputSchema") or entry.get("input_schema") or {}
        if isinstance(schema, str):
            try:
                schema = json.loads(schema)
            except json.JSONDecodeError:
                schema = {}
        if not isinstance(schema, dict) or schema.get("type") != "object":
            schema = {"type": "object", "properties": {}}
        local = _tool_name(record_name, remote_name)
        if local in built:
            continue
        built[local] = McpTool(
            local_name=local,
            remote_name=remote_name,
            description=(entry.get("description") or f"{remote_name} via {record_name}").strip(),
            parameters=schema,
            url=url,
            header_templates=headers,
            credential_ref=credential_ref,
            timeout=timeout,
        )
    return built
