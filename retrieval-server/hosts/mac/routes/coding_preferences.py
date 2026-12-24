"""Coding preference routes (CodingPreferenceService)."""
from fastapi import APIRouter, Request

from hosts.mac.routes import common

router = APIRouter(prefix=common.PREFIX)


@router.get("/coding-preferences")
async def listing(request: Request):
    from items import coding_preferences

    ident = common.identity(request)
    return await common.answer(coding_preferences.listing, common.storage(), ident.partition)


@router.get("/coding-preferences/{scope}/{item_id}")
async def one(scope: str, item_id: str, request: Request):
    from items import coding_preferences

    ident = common.identity(request)
    return await common.answer(coding_preferences.one, common.storage(), ident.partition, scope, item_id)


@router.put("/coding-preferences/{scope}/{item_id}")
async def save(scope: str, item_id: str, request: Request):
    from items import coding_preferences

    ident = common.identity(request)
    return await common.answer(coding_preferences.save, common.storage(), ident.partition, scope, item_id,
                               await common.body(request))


@router.delete("/coding-preferences/{scope}/{item_id}")
async def clear(scope: str, item_id: str, request: Request):
    from items import coding_preferences

    ident = common.identity(request)
    return await common.answer(coding_preferences.clear, common.storage(), ident.partition, scope, item_id, status=204)
