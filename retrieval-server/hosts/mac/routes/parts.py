"""Part routes (PartService). The lists of parts shared with the partition and
the Library, search and sharing are the cloud's: those are left to the app."""
from fastapi import APIRouter, Request, Response
from fastapi.responses import JSONResponse

from hosts.mac.routes import common

router = APIRouter(prefix=common.PREFIX)


def _unknown():
    from hosts.mac.routes import ROUTE_UNKNOWN

    return JSONResponse({"code": ROUTE_UNKNOWN}, status_code=404)


@router.post("/part")
async def create(request: Request):
    from items import parts

    ident = common.identity(request)
    return await common.answer(parts.create, common.storage(), ident.partition, await common.body(request))


@router.post("/part/draft")
async def start_draft(request: Request):
    from items import parts

    ident = common.identity(request)
    return await common.answer(parts.start_draft, common.storage(), ident.partition, await common.body(request))


@router.get("/parts")
async def listing(request: Request):
    from items import parts

    ident = common.identity(request)
    return await common.answer(lambda: parts.listing(
        common.storage(), ident.partition, scope=request.query_params.get("scope"),
        cursor=request.query_params.get("cursor"), limit=common.query(request, "limit")))


@router.api_route("/parts/search", methods=["GET"])
@router.api_route("/parts/shared", methods=["GET"])
@router.api_route("/parts/share", methods=["POST", "DELETE"])
async def left_to_the_app():
    return _unknown()


@router.get("/parts/{part_id}")
async def get(part_id: str, request: Request):
    from items import parts

    ident = common.identity(request)
    return await common.answer(parts.get, common.storage(), ident.partition, part_id)


@router.get("/parts/{part_id}/version")
async def get_version(part_id: str, request: Request):
    from items import parts

    ident = common.identity(request)
    return await common.answer(parts.get_version, common.storage(), ident.partition, part_id,
                               common.query(request, "version"))


@router.get("/parts/{part_id}/followers")
async def followers(part_id: str, request: Request):
    from items import parts

    ident = common.identity(request)
    return await common.answer(parts.followers, common.storage(), ident.partition, part_id)


@router.delete("/parts/{part_id}")
async def delete(part_id: str, request: Request):
    from items import parts

    ident = common.identity(request)
    freeze_own = request.query_params.get("freezeOwn") == "true"
    answered = await common.answer(lambda: parts.delete(common.storage(), ident.partition, part_id,
                                                        freeze_own=freeze_own))
    return Response(status_code=204) if answered.status_code == 200 else answered
