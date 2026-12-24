"""Mac-run MCP server routes (LocalMcpServerService)."""
from fastapi import APIRouter, Request

from hosts.mac.routes import common

router = APIRouter(prefix=common.PREFIX)


@router.get("/local-mcp-servers")
async def listing(request: Request):
    from items import mcp_servers

    ident = common.identity(request)
    return await common.answer(mcp_servers.listing, common.storage(), ident.partition)


@router.post("/local-mcp-servers")
async def create(request: Request):
    from items import mcp_servers

    ident = common.identity(request)
    return await common.answer(mcp_servers.create, common.storage(), ident.partition, await common.body(request),
                               status=201)


@router.get("/local-mcp-servers/{server_id}")
async def one(server_id: str, request: Request):
    from items import mcp_servers

    ident = common.identity(request)
    return await common.answer(mcp_servers.one, common.storage(), ident.partition, server_id)


@router.put("/local-mcp-servers/{server_id}")
async def update(server_id: str, request: Request):
    from items import mcp_servers

    ident = common.identity(request)
    return await common.answer(mcp_servers.update, common.storage(), ident.partition, server_id, await common.body(request))


@router.delete("/local-mcp-servers/{server_id}")
async def delete(server_id: str, request: Request):
    from items import mcp_servers

    ident = common.identity(request)
    return await common.answer(mcp_servers.delete, common.storage(), ident.partition, server_id, status=204)


@router.put("/local-mcp-servers/{server_id}/tools")
async def report_tools(server_id: str, request: Request):
    from items import mcp_servers

    ident = common.identity(request)
    return await common.answer(mcp_servers.report_tools, common.storage(), ident.partition, server_id,
                               await common.body(request))
