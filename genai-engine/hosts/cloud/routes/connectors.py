"""Connector endpoints: preview an API spec, discover an MCP server.

A connector is a thing you connect once that yields many tools. Both flows here
are the FIRST of two steps, and both are deliberately read-only: they fetch,
they parse, they return what the user would get, and they write nothing. The
second step — saving the chosen tools — belongs to the proxy, which owns
validation and storage.

Both take a URL the user typed, which is the whole reason these live here rather
than in the proxy or the browser: this is where the SSRF-hardened client is.
Every fetch goes through it, so a spec URL pointing at instance metadata or a
private address is refused before anything leaves the process.

Credential VALUES are never accepted in a request body. The caller names a
credential reference and this module resolves it from the customer's stored
blob, exactly as a real tool call does.
"""
import asyncio
import json
import logging

from fastapi import APIRouter, HTTPException, Request
from pydantic import BaseModel, Field

import service_auth
from content_logging import describe_error
from graph import messages
from graph.messages import CodedMessage
from graph.tool_credentials import resolve_tool_credentials
from graph_tools.providers.keys import KeyRefusedError, key_address, render_headers, secret_values
from graph_tools.providers import safe_client
from graph_tools.providers.http_tool import ToolDefinitionError, key_name
from graph_tools.providers.mcp_tool import DEFAULT_TIMEOUT_SECONDS as MCP_TIMEOUT_SECONDS
from graph_tools.providers.openapi import SpecError, operations_from_spec
from graph_tools.providers.template import TemplateError

logger = logging.getLogger(__name__)

router = APIRouter()

# A spec is a document, not a download. Anything past this is a sign the URL is
# not what the user thinks it is.
_MAX_SPEC_BYTES = 4 * 1024 * 1024
_SPEC_TIMEOUT_SECONDS = 20.0


class OpenApiPreviewRequest(BaseModel):
    customer_id: str
    spec_url: str
    credential_ref: str = ""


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


class McpDiscoverRequest(BaseModel):
    customer_id: str
    server_url: str
    credential_ref: str = ""
    headers: dict = Field(default_factory=dict)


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


def _coded(e: CodedMessage) -> dict:
    """The error fields of an ok=False response for a coded exception."""
    return {"error": str(e), "code": e.code, "params": e.params or None}


def _parse_spec_text(text: str) -> dict:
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


@router.post("/connectors/openapi/preview")
async def preview_openapi(req: OpenApiPreviewRequest, request: Request) -> OpenApiPreviewResponse:
    """Fetch an OpenAPI document and return the tools it would produce.

    Writes nothing. Everything it returns is a proposal the user approves.
    """
    req.customer_id = service_auth.require_customer(request, req.customer_id)
    if not req.customer_id:
        raise HTTPException(status_code=400, detail="customer_id is required")
    if not req.spec_url:
        return OpenApiPreviewResponse(ok=False, **messages.payload("CONNECTOR_PREVIEW_URL_MISSING"))

    try:
        response = await safe_client.request(
            "GET",
            req.spec_url,
            customer_id=req.customer_id,
            headers={"Accept": "application/json, application/yaml, text/yaml, */*"},
            timeout=_SPEC_TIMEOUT_SECONDS,
            max_bytes=_MAX_SPEC_BYTES,
        )
    except safe_client.UnsafeRequestError as e:
        logger.warning("OpenAPI preview refused for customer=%s: %s", req.customer_id, e)
        return OpenApiPreviewResponse(ok=False, **_coded(e))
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
        spec = _parse_spec_text(response.text)
        info, operations, skipped = operations_from_spec(spec)
    except SpecError as e:
        return OpenApiPreviewResponse(ok=False, **_coded(e))
    except Exception:
        logger.exception("OpenAPI preview: parsing failed for a spec at %s", key_address(req.spec_url))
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


@router.post("/connectors/mcp/discover")
async def discover_mcp(req: McpDiscoverRequest, request: Request) -> McpDiscoverResponse:
    """Connect to an MCP server and return the tools it offers.

    This is the list the user then APPROVES. Nothing is pinned here — the proxy
    saves the approved manifest — because the point of the two-step flow is that
    a human sees what the agent will be told about before it is bound.
    """
    req.customer_id = service_auth.require_customer(request, req.customer_id)
    if not req.customer_id:
        raise HTTPException(status_code=400, detail="customer_id is required")
    if not req.server_url:
        return McpDiscoverResponse(ok=False, **messages.payload("CONNECTOR_DISCOVER_URL_MISSING"))

    try:
        credential_ref = key_name(req.credential_ref)
    except ToolDefinitionError as e:
        return McpDiscoverResponse(ok=False, **_coded(e))
    credentials = {}
    if credential_ref:
        try:
            resolved = await asyncio.to_thread(
                resolve_tool_credentials, req.customer_id, {credential_ref}
            )
            key = resolved.get(credential_ref)
            credentials = key.values_for(req.server_url, {"url": req.server_url, "headers": req.headers}) if key else {}
        except KeyRefusedError as e:
            logger.warning("MCP discover: customer=%s refused a key — %s", req.customer_id, e.code)
            return McpDiscoverResponse(ok=False, **_coded(e))
        except Exception:
            logger.exception(
                "MCP discover: could not resolve credentials for customer=%s",
                req.customer_id,
            )
            return McpDiscoverResponse(
                ok=False, **messages.payload("CONNECTOR_DISCOVER_CREDENTIALS_UNREADABLE")
            )
        if not credentials:
            return McpDiscoverResponse(ok=False, **messages.payload("CONNECTOR_DISCOVER_NO_CREDENTIALS"))

    try:
        headers = render_headers(req.headers or {}, {}, credentials)
    except TemplateError as e:
        return McpDiscoverResponse(ok=False, **_coded(e))

    try:
        await safe_client.beside_the_loop(safe_client.validate_url, req.server_url, customer_id=req.customer_id)
    except safe_client.UnsafeRequestError as e:
        logger.warning("MCP discover refused for customer=%s: %s", req.customer_id, e)
        return McpDiscoverResponse(ok=False, **_coded(e))

    try:
        server_name, tools = await _list_mcp_tools(req.server_url, headers, secret_values(credentials), req.customer_id)
    except safe_client.UnsafeRequestError as e:
        logger.warning("MCP discover refused at connect for customer=%s: %s", req.customer_id, e)
        return McpDiscoverResponse(ok=False, **_coded(e))
    except Exception as e:
        logger.warning("MCP discover failed for %s: %s", key_address(req.server_url), describe_error(e))
        return McpDiscoverResponse(ok=False, **messages.payload("CONNECTOR_DISCOVER_UNREACHABLE"))

    if not tools:
        return McpDiscoverResponse(
            ok=False,
            server_name=server_name,
            **messages.payload("CONNECTOR_DISCOVER_NO_TOOLS"),
        )

    return McpDiscoverResponse(
        ok=True, server_name=server_name, tool_count=len(tools), tools=tools
    )


async def _list_mcp_tools(server_url: str, headers: dict, secrets: list[str], customer_id: str):
    """One connection, one tools/list, then close. `secrets` are the values in `headers`: what the
    server says comes back without them.

    The server's own `instructions` are deliberately ignored: that is a third
    party offering text for our prompt, and it is not going there.
    """
    from graph_tools.providers.mcp_tool import mcp_session

    async with mcp_session(server_url, headers, MCP_TIMEOUT_SECONDS, customer_id=customer_id) as client:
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
