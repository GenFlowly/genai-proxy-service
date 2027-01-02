"""Connector, tool and tool-credential routes (ConnectorsService). The MCP
discovery and the OpenAPI preview are the cloud's own (engine/connectors_discovery.py),
their requests through the connector gateway for the draft the app made of the
page's request (`x-connector-draft`), which names the address and the key."""
import asyncio
import logging

from fastapi import APIRouter, Request, Response
from fastapi.responses import JSONResponse

from hosts.mac.routes import common

logger = logging.getLogger(__name__)

router = APIRouter(prefix=common.PREFIX)


@router.get("/connectors")
async def listing(request: Request):
    from items import connectors

    ident = common.identity(request)
    return await common.answer(connectors.listing, common.storage(), ident.partition, common.device(request))


@router.delete("/connectors/{connector_id}")
async def delete(connector_id: str, request: Request):
    from items import connectors

    ident = common.identity(request)
    return await common.answer(connectors.delete, common.storage(), ident.partition, connector_id)


@router.post("/connectors/mcp/connect")
async def connect_mcp(request: Request):
    from items import connectors

    ident = common.identity(request)
    return await common.answer(connectors.connect_mcp, common.storage(), ident.partition, await common.body(request),
                               common.device(request))


@router.post("/connectors/openapi/import")
async def import_openapi(request: Request):
    from items import connectors

    ident = common.identity(request)
    return await common.answer(connectors.import_openapi, common.storage(), ident.partition, await common.body(request),
                               common.device(request))


DRAFT_HEADER = "x-connector-draft"


def _draft(request: Request):
    """The app's draft of this request, or the refusal without one."""
    draft = request.headers.get(DRAFT_HEADER)
    if not draft:
        return None, JSONResponse({"code": "CONNECTOR_DRAFT_MISSING"}, status_code=400)
    return draft, None


@router.post("/connectors/mcp/discover")
async def discover_mcp(request: Request):
    import connectors_discovery
    from ports import partition
    from ports.connector_net import Via

    ident = common.identity(request)
    draft, refused = _draft(request)
    if refused is not None:
        return refused
    body = await common.body(request)
    fields = (body.get("serverUrl", ""), body.get("credentialRef", ""), body.get("headers", {})) if isinstance(body, dict) else None
    if fields is None or not all(isinstance(f, str) for f in fields[:2]) or not isinstance(fields[2], dict):
        return JSONResponse({"code": "INVALID_BODY"}, status_code=400)
    with partition.use(ident.partition):
        found = await connectors_discovery.discover_mcp(ident.partition, *fields, via=Via(draft=draft))
    return found.model_dump()


@router.post("/connectors/openapi/preview")
async def preview_openapi(request: Request):
    import connectors_discovery
    from ports import partition
    from ports.connector_net import Via

    ident = common.identity(request)
    draft, refused = _draft(request)
    if refused is not None:
        return refused
    body = await common.body(request)
    spec_url = body.get("specUrl", "") if isinstance(body, dict) else None
    if not isinstance(spec_url, str):
        return JSONResponse({"code": "INVALID_BODY"}, status_code=400)
    with partition.use(ident.partition):
        previewed = await connectors_discovery.preview_openapi(ident.partition, spec_url, via=Via(draft=draft))
    return previewed.model_dump()


@router.get("/tools")
async def tools(request: Request):
    from items import connectors

    ident = common.identity(request)
    return await common.answer(connectors.tools, common.storage(), ident.partition)


@router.get("/tool-credentials/sealing-key")
async def sealing_key(request: Request):
    common.identity(request)
    return {"local": True}


def _held_now(partition: str) -> set[str]:
    """The connector keys the vault holds for the partition now. A key is listed by what the vault holds, not by
    the name kept here: the app removes a connector's key with the connector (UA-994)."""
    from hosts.mac import credentials

    credentials.forget(partition)
    return set(credentials.connector_keys(partition))


@router.get("/tool-credentials")
async def credentials(request: Request):
    from hosts.mac import keys
    from items import connectors

    ident = common.identity(request)
    try:
        held = await asyncio.to_thread(_held_now, ident.partition)
    except Exception as e:
        logger.warning("Could not list this Mac's connector keys (%s)", type(e).__name__)
        return JSONResponse({"code": "KEY_STORE_UNAVAILABLE"}, status_code=503)
    listed = await asyncio.to_thread(connectors.credentials, common.storage(), ident.partition)
    web_search = await asyncio.to_thread(keys.web_search_status, ident.partition)
    statuses = [s for s in listed["toolCredentialStatuses"] if not keys.is_web_search(s.get("toolType")) and s.get("toolType") in held]
    return {"toolCredentialStatuses": sorted([*statuses, *([web_search] if web_search else [])], key=lambda s: s["toolType"])}


@router.post("/tool-credentials")
async def store_credential(request: Request):
    """A connector's key is the app's: it keeps the value in its vault and sends
    the name and settings only. WEB_SEARCH's is a vendor key, handed to keys.py."""
    from hosts.mac import keys
    from items import connectors

    ident = common.identity(request)
    body = await common.body(request)
    if isinstance(body, dict) and keys.is_web_search(body.get("toolType")):
        return await keys.store_web_search(ident.partition, body)
    return await common.answer(connectors.store_credential, common.storage(), ident.partition, body)


@router.delete("/tool-credentials/{tool_type}")
async def delete_credential(tool_type: str, request: Request):
    from hosts.mac import keys
    from items import connectors

    ident = common.identity(request)
    if keys.is_web_search(tool_type):
        await keys.delete_web_search(ident.partition)
        return Response(status_code=204)
    return await common.answer(connectors.delete_credential, common.storage(), ident.partition, tool_type, status=204)
