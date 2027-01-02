"""Connector endpoints: preview an API spec, discover an MCP server.

A connector is a thing you connect once that yields many tools. Both flows here
are the FIRST of two steps, and both are deliberately read-only: they fetch,
they parse, they return what the user would get, and they write nothing. The
second step — saving the chosen tools — belongs to the proxy, which owns
validation and storage.

Both take a URL the user typed, which is the whole reason these live here rather
than in the proxy or the browser: this is where the SSRF-hardened client is.
Every fetch goes through it, so a spec URL pointing at instance metadata or a
private address is refused before anything leaves the process. The work is
engine/connectors_discovery.py's, which the Mac host's routes call as well.

Credential VALUES are never accepted in a request body. The caller names a
credential reference and it is resolved from the customer's stored blob,
exactly as a real tool call does.
"""
from fastapi import APIRouter, HTTPException, Request
from pydantic import BaseModel, Field

import connectors_discovery
import service_auth
from connectors_discovery import (  # noqa: F401  (the route's shapes, as callers import them from here)
    McpDiscoveredTool,
    McpDiscoverResponse,
    OpenApiOperation,
    OpenApiPreviewResponse,
    SkippedOperation,
)
from graph.tool_credentials import resolve_tool_credentials
from graph_tools.providers import safe_client  # noqa: F401  (the one client the fetches go through)

router = APIRouter()

_list_mcp_tools = connectors_discovery.list_mcp_tools


class OpenApiPreviewRequest(BaseModel):
    customer_id: str
    spec_url: str
    credential_ref: str = ""


class McpDiscoverRequest(BaseModel):
    customer_id: str
    server_url: str
    credential_ref: str = ""
    headers: dict = Field(default_factory=dict)


@router.post("/connectors/openapi/preview")
async def preview_openapi(req: OpenApiPreviewRequest, request: Request) -> OpenApiPreviewResponse:
    """Fetch an OpenAPI document and return the tools it would produce.

    Writes nothing. Everything it returns is a proposal the user approves.
    """
    req.customer_id = service_auth.require_customer(request, req.customer_id)
    if not req.customer_id:
        raise HTTPException(status_code=400, detail="customer_id is required")
    return await connectors_discovery.preview_openapi(req.customer_id, req.spec_url)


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
    return await connectors_discovery.discover_mcp(
        req.customer_id, req.server_url, req.credential_ref, req.headers,
        resolve=resolve_tool_credentials, list_tools=_list_mcp_tools,
    )
