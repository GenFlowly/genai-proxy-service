"""Instruction routes (InstructionService, InstructionUsageService) and the
templates. Search and sharing are the cloud's: those paths are left to the app."""
from fastapi import APIRouter, Request
from fastapi.responses import JSONResponse

from hosts.mac.routes import common

router = APIRouter(prefix=common.PREFIX)


@router.post("/instruction")
async def create(request: Request):
    from items import instructions

    ident = common.identity(request)
    return await common.answer(instructions.create, common.storage(), ident.partition, await common.body(request))


@router.post("/instruction/draft")
async def start_draft(request: Request):
    from items import instructions

    ident = common.identity(request)
    return await common.answer(instructions.start_draft, common.storage(), ident.partition, await common.body(request))


@router.get("/instruction/version")
async def get_version(request: Request):
    from items import instructions

    ident = common.identity(request)
    return await common.answer(instructions.get_version, common.storage(), ident.partition,
                               common.query(request, "instructionId"), common.query(request, "version"))


@router.get("/instruction/{instruction_id}/usage")
async def usage(instruction_id: str, request: Request):
    from items import instructions

    ident = common.identity(request)
    return await common.answer(instructions.usage, common.storage(), ident.partition, instruction_id)


@router.api_route("/instruction/share", methods=["POST", "DELETE"])
@router.api_route("/instruction/shared", methods=["GET"])
async def left_to_the_app():
    from hosts.mac.routes import ROUTE_UNKNOWN

    return JSONResponse({"code": ROUTE_UNKNOWN}, status_code=404)


@router.delete("/instruction/{instruction_id}")
async def delete(instruction_id: str, request: Request):
    from items import instructions

    ident = common.identity(request)
    return await common.answer(instructions.delete, common.storage(), ident.partition, instruction_id)


@router.get("/instructions")
async def listing(request: Request):
    from items import instructions

    ident = common.identity(request)
    every = request.query_params.get("all") == "true"
    return await common.answer(instructions.listing, common.storage(), ident.partition, every_version=every)


@router.get("/instructions/recent")
async def recent(request: Request):
    from items import instructions

    ident = common.identity(request)
    return await common.answer(instructions.recent, common.storage(), ident.partition, common.query(request, "limit"))


@router.get("/instructions/templates")
async def templates(request: Request):
    from items import templates

    ident = common.identity(request)
    return await common.answer(templates.templates, common.storage(), ident.partition)
