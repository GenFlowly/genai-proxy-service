"""Project routes in both spaces (ProjectService)."""
from fastapi import APIRouter, Request

from hosts.mac.routes import common

router = APIRouter(prefix=common.PREFIX)


def _space(request: Request):
    from items.common import parse_space

    return parse_space(request.query_params.get("space"))


@router.get("/projects")
async def listing(request: Request):
    from items import projects

    ident = common.identity(request)
    return await common.answer(lambda: projects.listing(
        common.storage(), ident.partition, space=_space(request), page_size=common.query(request, "pageSize"),
        cursor=request.query_params.get("lastEvaluatedKey")))


@router.get("/projects/conversations")
async def conversations_of(request: Request):
    from items import conversations

    ident = common.identity(request)
    return await common.answer(lambda: conversations.in_project(
        common.storage(), ident.partition, common.query(request, "projectId"), space=_space(request),
        page_size=request.query_params.get("pageSize"), cursor=request.query_params.get("lastEvaluatedKey")))


@router.post("/project")
async def create(request: Request):
    from items import projects

    ident = common.identity(request)
    return await common.answer(projects.create, common.storage(), ident.partition, await common.body(request))


@router.post("/project/rename")
async def rename(request: Request):
    from items import projects

    ident = common.identity(request)
    return await common.answer(projects.rename, common.storage(), ident.partition, common.query(request, "projectId"),
                               await common.body(request))


@router.delete("/project")
async def delete(request: Request):
    from items import projects

    ident = common.identity(request)
    return await common.answer(projects.delete, common.storage(), ident.partition, common.query(request, "projectId"))
