"""Dry-run endpoint for declarative tools.

A customer-defined tool is a template plus a credential, and the most common
way it goes wrong is silently: it returns 200 with a body that means nothing to
the model, and the agent starts quietly answering from garbage. A dry run is
the gate that catches that before the tool is ever bound, which is why a tool
stays in `draft` until one succeeds.

The response deliberately shows three things, because each catches a different
mistake:

  request     what would actually go out, with credential values MASKED —
              catches a wrong header name, a missing argument, a bad path
  response    the raw upstream reply, truncated — catches auth and shape errors
  model_sees  the exact string the model would receive — catches the silent
              failure above, where the call works but the transform yields
              nothing useful

The tool definition is supplied in the request body rather than read from
DynamoDB, so a draft can be tested before it is saved. Credentials are never
accepted from the caller: they are resolved here from the customer's stored
blob, exactly as they are during a real run.
"""
import asyncio
import logging

from fastapi import APIRouter, HTTPException, Request
from pydantic import BaseModel, Field

import service_auth
from graph import messages
from graph.messages import CodedMessage
from graph.tool_credentials import resolve_tool_credentials
from graph_tools.providers.keys import KeyRefusedError, key_address, secret_values
from graph_tools.providers import safe_client
from graph_tools.providers.http_tool import HttpTool, ToolDefinitionError, as_dict
from graph_tools.providers.mcp_tool import mcp_tools_from_record
from graph_tools.providers.template import TemplateError, render_mapping

logger = logging.getLogger(__name__)

router = APIRouter()

# What a credential value is replaced with in the echoed request. Long enough
# to be obviously a mask, not derived from the real value's length.
_MASK = "••••••••"

_MAX_ECHOED_BODY_CHARS = 4000


class DryRunRequest(BaseModel):
    customer_id: str
    # The tool record, in the same shape the CustomerTools table stores. Passed
    # in rather than loaded so an unsaved draft can be tested.
    tool: dict
    args: dict = Field(default_factory=dict)


class DryRunPreparedRequest(BaseModel):
    method: str
    url: str
    headers: dict = Field(default_factory=dict)
    query: dict = Field(default_factory=dict)
    body: object | None = None


class DryRunUpstreamResponse(BaseModel):
    status_code: int
    body: str
    truncated: bool = False


class DryRunResponse(BaseModel):
    ok: bool
    # Present whenever the request could be rendered, even if the call failed.
    request: DryRunPreparedRequest | None = None
    response: DryRunUpstreamResponse | None = None
    # The exact string the model would receive as this tool's result.
    model_sees: str | None = None
    error: str | None = None
    code: str | None = None
    params: dict[str, str] | None = None
    detail: str | None = None


def _coded(e: CodedMessage) -> dict:
    """The error fields of an ok=False response for a coded exception."""
    return {"error": str(e), "code": e.code, "params": e.params or None}


def _masked_credentials(credentials: dict) -> dict:
    """Same keys, masked values — so rendering with these produces a request
    identical to the real one except where a secret would appear. Masking by
    re-rendering avoids searching the outbound request for secret substrings,
    which misses any value the template transformed."""
    return {key: _MASK for key in (credentials or {})}


@router.post("/tools/dry-run")
async def dry_run(req: DryRunRequest, request: Request) -> DryRunResponse:
    req.customer_id = service_auth.require_customer(request, req.customer_id)
    if not req.customer_id:
        raise HTTPException(status_code=400, detail="customer_id is required")

    # An MCP record is a server, not a call, so proving it means something
    # different: connect, and check the server still offers what was approved.
    # Without this branch an MCP connector could never leave draft, because
    # draft is left by a successful dry run and nothing else.
    if ((req.tool or {}).get("provider") or "http").lower() == "mcp":
        return await _dry_run_mcp(req)

    try:
        tool = HttpTool(req.tool or {})
    except ToolDefinitionError as e:
        # A definition problem, not a run problem: report it as a normal result
        # so the UI can show it inline on the form.
        return DryRunResponse(ok=False, **_coded(e))

    credentials = {}
    if tool.credential_ref:
        try:
            resolved = await asyncio.to_thread(
                resolve_tool_credentials, req.customer_id, {tool.credential_ref}
            )
            key = resolved.get(tool.credential_ref)
            credentials = key.values_for(tool.origin, tool.templates) if key else {}
        except KeyRefusedError as e:
            logger.warning("Dry run: customer=%s refused a key — %s", req.customer_id, e.code)
            return DryRunResponse(ok=False, **_coded(e))
        except Exception:
            logger.exception(
                "Dry run: could not resolve credentials for customer=%s ref=%s",
                req.customer_id, tool.credential_ref,
            )
            return DryRunResponse(ok=False, **messages.payload("DRY_RUN_CREDENTIALS_UNREADABLE"))
        if not credentials:
            return DryRunResponse(
                ok=False,
                **messages.payload("DRY_RUN_NO_CREDENTIALS", {"credentialRef": tool.credential_ref}),
            )

    # Render twice: once for the wire, once for display. The masked render is
    # what the caller sees, so a secret cannot reach the UI or its logs.
    try:
        prepared = tool.build_request(req.args or {}, credentials)
        display = tool.build_request(req.args or {}, _masked_credentials(credentials))
    except (TemplateError, ToolDefinitionError) as e:
        return DryRunResponse(ok=False, **_coded(e))

    echoed = DryRunPreparedRequest(
        method=display["method"],
        url=display["url"],
        headers=display["headers"],
        query=display["query"],
        body=display["body"],
    )

    try:
        response = await safe_client.request(
            prepared["method"],
            prepared["url"],
            headers=prepared["headers"],
            params=prepared["query"] or None,
            json_body=prepared["body"] if tool.body_type == "json" else None,
            form_body=prepared["body"] if tool.body_type == "form" else None,
        )
    except safe_client.UnsafeRequestError as e:
        return DryRunResponse(ok=False, request=echoed, **_coded(e))
    except Exception as e:
        logger.warning(
            "Dry run: request to %s failed — %s", tool.origin, safe_client.redact(e, secret_values(credentials)),
        )
        return DryRunResponse(
            ok=False,
            request=echoed,
            **messages.payload("DRY_RUN_UNREACHABLE", {"origin": tool.origin},
                               detail=messages.vendor_reason(e, *secret_values(credentials))),
        )

    body = safe_client.redact(response.text, secret_values(credentials), cut_off=response.truncated)
    upstream = DryRunUpstreamResponse(
        status_code=response.status_code,
        body=body[:_MAX_ECHOED_BODY_CHARS],
        truncated=response.truncated or len(body) > _MAX_ECHOED_BODY_CHARS,
    )

    failure = {} if response.ok else messages.payload("DRY_RUN_HTTP_STATUS", {"status": response.status_code})
    return DryRunResponse(
        ok=response.ok,
        request=echoed,
        response=upstream,
        model_sees=tool.transform_response(response, credentials),
        **failure,
    )


async def _dry_run_mcp(req: DryRunRequest) -> DryRunResponse:
    """Prove an MCP connector by connecting and comparing manifests.

    The three panels carry over, meaning something slightly different: the
    "request" is the connection with credentials masked, the "response" is what
    the server offers right now, and `model_sees` is the tool list the agent
    would actually be told about.

    DRIFT IS THE POINT. Binding uses the manifest pinned at connect time, so a
    server that has since added, removed or REWORDED a tool is reported here
    rather than silently taking effect. A reworded description is the one worth
    catching: it is text placed straight into the model's context.
    """
    record = req.tool or {}
    try:
        pinned = mcp_tools_from_record(record)
    except ToolDefinitionError as e:
        return DryRunResponse(ok=False, **_coded(e))
    if not pinned:
        return DryRunResponse(ok=False, **messages.payload("DRY_RUN_MCP_NOT_APPROVED"))

    server_request = as_dict(record.get("request"), "request")
    url = (server_request.get("url") or "").strip()
    header_templates = server_request.get("headers") or {}
    credential_ref = (record.get("credentialRef") or "").strip()

    credentials: dict = {}
    if credential_ref:
        try:
            resolved = await asyncio.to_thread(
                resolve_tool_credentials, req.customer_id, {credential_ref}
            )
            key = resolved.get(credential_ref)
            credentials = key.values_for(url, {"url": url, "headers": header_templates}) if key else {}
        except KeyRefusedError as e:
            logger.warning("MCP dry run: customer=%s refused a key — %s", req.customer_id, e.code)
            return DryRunResponse(ok=False, **_coded(e))
        except Exception:
            logger.exception("MCP dry run: credential lookup failed for %s", req.customer_id)
            return DryRunResponse(ok=False, **messages.payload("DRY_RUN_MCP_CREDENTIALS_UNREADABLE"))
        if not credentials:
            return DryRunResponse(
                ok=False, **messages.payload("DRY_RUN_MCP_NO_CREDENTIALS", {"credentialRef": credential_ref})
            )

    try:
        headers = render_mapping(header_templates, {}, credentials)
        masked = render_mapping(header_templates, {}, _masked_credentials(credentials))
    except TemplateError as e:
        return DryRunResponse(ok=False, **_coded(e))

    echoed = DryRunPreparedRequest(method="CONNECT", url=url, headers=masked)

    try:
        safe_client.validate_url(url)
    except safe_client.UnsafeRequestError as e:
        return DryRunResponse(ok=False, request=echoed, **_coded(e))

    # Reuse discovery rather than a second client: one code path, one set of
    # rules about what the server is allowed to tell us.
    from routes.connectors import _list_mcp_tools

    try:
        server_name, live = await _list_mcp_tools(url, headers, secret_values(credentials))
    except Exception as e:
        logger.warning(
            "MCP dry run: %s unreachable — %s",
            key_address(url), safe_client.redact(e, secret_values(credentials)),
        )
        return DryRunResponse(ok=False, request=echoed, **messages.payload("DRY_RUN_MCP_UNREACHABLE"))

    live_by_name = {t.name: t for t in live}
    pinned_by_remote = {t.remote_name: t for t in pinned.values()}

    missing = sorted(set(pinned_by_remote) - set(live_by_name))
    added = sorted(set(live_by_name) - set(pinned_by_remote))
    reworded = sorted(
        name for name, tool in pinned_by_remote.items()
        if name in live_by_name
        and (live_by_name[name].description or "").strip() != (tool.description or "").strip()
    )

    changes = {
        name: ", ".join(names)
        for name, names in (("missing", missing), ("added", added), ("reworded", reworded))
        if names
    }
    drift = {}
    if changes:
        code = "DRY_RUN_MCP_TOOLS_CHANGED_" + "_".join(name.upper() for name in changes)
        drift = messages.payload(code, changes)

    summary = "\n".join(
        f"- {name}: {(tool.description or '').strip()[:200]}"
        for name, tool in sorted(pinned.items())
    )
    model_sees = (
        f"The agent would be offered {len(pinned)} tool(s) from "
        f"{server_name or 'this server'}:\n{summary}"
    )

    body = "\n".join(f"{t.name}: {(t.description or '').strip()[:200]}" for t in live)
    return DryRunResponse(
        ok=not missing,
        request=echoed,
        response=DryRunUpstreamResponse(
            status_code=200,
            body=body[:_MAX_ECHOED_BODY_CHARS],
            truncated=len(body) > _MAX_ECHOED_BODY_CHARS,
        ),
        model_sees=model_sees,
        **drift,
    )
