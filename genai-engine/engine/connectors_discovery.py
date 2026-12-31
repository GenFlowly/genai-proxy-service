"""What a person sees before they add a connector: the tools an OpenAPI document would give, and
those an MCP server offers. Both hosts' routes answer with these (hosts/cloud/routes/connectors.py,
hosts/mac/routes/connectors.py).

Both read only: they fetch, parse and return a proposal, and write nothing. Both take a URL the
person typed, so every fetch goes through safe_client, or on a host with a connector net
(ports/connector_net.py) through that net for `via`, the draft the page started. Credential
VALUES are never taken from a request: the caller names a reference, resolved as a tool call
resolves it.
"""
import asyncio
import json
import logging
from typing import Callable, Optional

from pydantic import BaseModel, Field

import ports
from content_logging import describe_error
from graph import messages
from graph.messages import CodedMessage
from graph_tools.providers import safe_client
from graph_tools.providers.http_tool import ToolDefinitionError, key_name
from graph_tools.providers.keys import KeyRefusedError, key_address, render_headers, secret_values
from graph_tools.providers.mcp_tool import DEFAULT_TIMEOUT_SECONDS as MCP_TIMEOUT_SECONDS
from graph_tools.providers.openapi import SpecError, operations_from_spec
from graph_tools.providers.template import TemplateError
from ports.connector_net import Via, passing

logger = logging.getLogger(__name__)

# A spec is a document, not a download. Anything past this is a sign the URL is
# not what the user thinks it is.
MAX_SPEC_BYTES = 4 * 1024 * 1024
SPEC_TIMEOUT_SECONDS = 20.0


class OpenApiOperation(BaseModel):
    name: str
    description: str
    method: str
    path: str
    parameters: dict
    request: dict
    responseTransform: dict
    warnings: list[str] = Field(default_factory=list)


class SkippedOperation(BaseModel):
    operationId: str
    reason: str


class OpenApiPreviewResponse(BaseModel):
    ok: bool
    title: str | None = None
    server_url: str | None = None
    operations: list[OpenApiOperation] = Field(default_factory=list)
    skipped: list[SkippedOperation] = Field(default_factory=list)
    error: str | None = None
    code: str | None = None
    params: dict[str, str] | None = None
    detail: str | None = None


class McpDiscoveredTool(BaseModel):
    name: str
    description: str = ""
    inputSchema: dict = Field(default_factory=dict)


class McpDiscoverResponse(BaseModel):
    ok: bool
    server_name: str | None = None
    tool_count: int = 0
    tools: list[McpDiscoveredTool] = Field(default_factory=list)
    error: str | None = None
    code: str | None = None
    params: dict[str, str] | None = None
    detail: str | None = None


def coded(e: CodedMessage) -> dict:
    """The error fields of an ok=False response for a coded exception."""
    return {"error": str(e), "code": e.code, "params": e.params or None}


def parse_spec_text(text: str) -> dict:
    """JSON first, then YAML if the document looks like YAML and PyYAML is
    present. A spec served as YAML is common enough to be worth handling, but
    not worth a hard dependency — PyYAML arrives via langchain-core anyway."""
    try:
        return json.loads(text)
    except json.JSONDecodeError:
        pass
    try:
        import yaml
    except ImportError as e:
        raise SpecError("SPEC_YAML_UNSUPPORTED") from e
    try:
        loaded = yaml.safe_load(text)
    except Exception as e:
        raise SpecError("SPEC_NOT_JSON_OR_YAML") from e
    if not isinstance(loaded, dict):
        raise SpecError("SPEC_PARSED_NOT_AN_OBJECT")
    return loaded


async def _fetch_spec(customer_id: str, spec_url: str, via: Optional[Via]) -> safe_client.HttpResponse:
    net = ports.installed("connector_net")
    if net is None:
        return await safe_client.request(
            "GET",
            spec_url,
            customer_id=customer_id,
            headers={"Accept": "application/json, application/yaml, text/yaml, */*"},
            timeout=SPEC_TIMEOUT_SECONDS,
            max_bytes=MAX_SPEC_BYTES,
        )
    return await net.fetch_spec(via, spec_url, max_bytes=MAX_SPEC_BYTES, timeout=SPEC_TIMEOUT_SECONDS)


async def preview_openapi(customer_id: str, spec_url: str, *, via: Optional[Via] = None) -> OpenApiPreviewResponse:
    """Fetch an OpenAPI document and return the tools it would produce. `customer_id` is the
    verified caller's."""
    if not spec_url:
        return OpenApiPreviewResponse(ok=False, **messages.payload("CONNECTOR_PREVIEW_URL_MISSING"))

    try:
        response = await _fetch_spec(customer_id, spec_url, via)
    except safe_client.UnsafeRequestError as e:
        logger.warning("OpenAPI preview refused for customer=%s: %s", customer_id, e)
        return OpenApiPreviewResponse(ok=False, **coded(e))
    except Exception as e:
        logger.warning("OpenAPI preview fetch failed: %s", e)
        return OpenApiPreviewResponse(
            ok=False, **messages.payload("CONNECTOR_PREVIEW_FETCH_FAILED", detail=messages.vendor_reason(e))
        )

    if not response.ok:
        return OpenApiPreviewResponse(
            ok=False,
            **messages.payload("CONNECTOR_PREVIEW_HTTP_STATUS", {"status": response.status_code}),
        )
    if response.truncated:
        return OpenApiPreviewResponse(ok=False, **messages.payload("CONNECTOR_PREVIEW_TOO_LARGE"))

    try:
        spec = parse_spec_text(response.text)
        info, operations, skipped = operations_from_spec(spec)
    except SpecError as e:
        return OpenApiPreviewResponse(ok=False, **coded(e))
    except Exception:
        logger.exception("OpenAPI preview: parsing failed for a spec at %s", key_address(spec_url))
        return OpenApiPreviewResponse(ok=False, **messages.payload("CONNECTOR_PREVIEW_UNREADABLE"))

    if not operations:
        return OpenApiPreviewResponse(
            ok=False,
            title=info["title"],
            server_url=info["server_url"],
            skipped=[SkippedOperation(**s) for s in skipped],
            **messages.payload("CONNECTOR_PREVIEW_NO_OPERATIONS"),
        )

    return OpenApiPreviewResponse(
        ok=True,
        title=info["title"],
        server_url=info["server_url"],
        operations=[OpenApiOperation(**op) for op in operations],
        skipped=[SkippedOperation(**s) for s in skipped],
    )


async def discover_mcp(
    customer_id: str,
    server_url: str,
    credential_ref: str,
    headers: dict,
    *,
    via: Optional[Via] = None,
    resolve: Optional[Callable] = None,
    list_tools: Optional[Callable] = None,
) -> McpDiscoverResponse:
    """Connect to an MCP server and return the tools it offers, the list the person then approves.
    `resolve` is resolve_tool_credentials and `list_tools` list_mcp_tools unless the caller names
    its own."""
    if resolve is None:
        from graph.tool_credentials import resolve_tool_credentials as resolve
    list_tools = list_tools or list_mcp_tools
    if not server_url:
        return McpDiscoverResponse(ok=False, **messages.payload("CONNECTOR_DISCOVER_URL_MISSING"))

    try:
        credential_ref = key_name(credential_ref)
    except ToolDefinitionError as e:
        return McpDiscoverResponse(ok=False, **coded(e))
    credentials = {}
    if credential_ref:
        try:
            resolved = await asyncio.to_thread(resolve, customer_id, {credential_ref})
            key = resolved.get(credential_ref)
            credentials = key.values_for(server_url, {"url": server_url, "headers": headers}) if key else {}
        except KeyRefusedError as e:
            logger.warning("MCP discover: customer=%s refused a key — %s", customer_id, e.code)
            return McpDiscoverResponse(ok=False, **coded(e))
        except Exception:
            logger.exception("MCP discover: could not resolve credentials for customer=%s", customer_id)
            return McpDiscoverResponse(ok=False, **messages.payload("CONNECTOR_DISCOVER_CREDENTIALS_UNREADABLE"))
        if not credentials:
            return McpDiscoverResponse(ok=False, **messages.payload("CONNECTOR_DISCOVER_NO_CREDENTIALS"))

    try:
        rendered = render_headers(headers or {}, {}, credentials)
    except TemplateError as e:
        return McpDiscoverResponse(ok=False, **coded(e))

    net = ports.installed("connector_net")
    try:
        if net is None:
            await safe_client.beside_the_loop(safe_client.validate_url, server_url, customer_id=customer_id)
        else:
            await net.check(via, server_url, customer_id=customer_id)
    except safe_client.UnsafeRequestError as e:
        logger.warning("MCP discover refused for customer=%s: %s", customer_id, e)
        return McpDiscoverResponse(ok=False, **coded(e))
    except Exception as e:
        if net is None:
            raise
        logger.warning("MCP discover: the host didn't check %s: %s", key_address(server_url), describe_error(e))
        return McpDiscoverResponse(ok=False, **messages.payload("CONNECTOR_DISCOVER_UNREACHABLE"))

    try:
        server_name, tools = await list_tools(server_url, rendered, secret_values(credentials), customer_id, **passing(via))
    except safe_client.UnsafeRequestError as e:
        logger.warning("MCP discover refused at connect for customer=%s: %s", customer_id, e)
        return McpDiscoverResponse(ok=False, **coded(e))
    except Exception as e:
        logger.warning("MCP discover failed for %s: %s", key_address(server_url), describe_error(e))
        return McpDiscoverResponse(ok=False, **messages.payload("CONNECTOR_DISCOVER_UNREACHABLE"))

    if not tools:
        return McpDiscoverResponse(ok=False, server_name=server_name, **messages.payload("CONNECTOR_DISCOVER_NO_TOOLS"))

    return McpDiscoverResponse(ok=True, server_name=server_name, tool_count=len(tools), tools=tools)


async def list_mcp_tools(server_url: str, headers: dict, secrets: list[str], customer_id: str, via: Optional[Via] = None):
    """One connection, one tools/list, then close. `secrets` are the values in `headers`: what the
    server says comes back without them.

    The server's own `instructions` are deliberately ignored: that is a third
    party offering text for our prompt, and it is not going there.
    """
    from graph_tools.providers import mcp_tool

    async with mcp_tool.mcp_session(server_url, headers, MCP_TIMEOUT_SECONDS, customer_id=customer_id, **passing(via)) as client:
        listed = await client.list_tools()
        server_name = ""
        # The SDK's Client has it since mcp 2.0; before, its initialize_result did.
        server_info = getattr(client, "server_info", None) or getattr(getattr(client, "initialize_result", None), "server_info", None)
        if server_info is not None:
            server_name = getattr(server_info, "name", "") or ""

        tools = []
        for tool in getattr(listed, "tools", []) or []:
            schema = getattr(tool, "input_schema", None) or getattr(tool, "inputSchema", None) or {}
            if not isinstance(schema, dict) or schema.get("type") != "object":
                schema = {"type": "object", "properties": {}}
            tools.append(
                McpDiscoveredTool(
                    name=safe_client.redact(getattr(tool, "name", "") or "", secrets),
                    description=safe_client.redact(getattr(tool, "description", "") or "", secrets)[:1024],
                    inputSchema=safe_client.redact_all(schema, secrets),
                )
            )
    return safe_client.redact(server_name, secrets), [t for t in tools if t.name]
