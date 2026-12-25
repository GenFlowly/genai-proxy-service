"""Connector, tool and tool-credential routes (ConnectorsService). The MCP
discovery and the OpenAPI preview reach the network, so this host has no
route for them: they answer ENGINE_ROUTE_UNKNOWN and the app serves them."""
import asyncio

from fastapi import APIRouter, Request, Response

from hosts.mac.routes import common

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


@router.get("/tools")
async def tools(request: Request):
    from items import connectors

    ident = common.identity(request)
    return await common.answer(connectors.tools, common.storage(), ident.partition)


@router.get("/tool-credentials/sealing-key")
async def sealing_key(request: Request):
    common.identity(request)
    return {"local": True}


@router.get("/tool-credentials")
async def credentials(request: Request):
    from hosts.mac import keys
    from items import connectors

    ident = common.identity(request)
    listed = await asyncio.to_thread(connectors.credentials, common.storage(), ident.partition)
    web_search = await asyncio.to_thread(keys.web_search_status, ident.partition)
    statuses = [s for s in listed["toolCredentialStatuses"] if not keys.is_web_search(s.get("toolType"))]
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
