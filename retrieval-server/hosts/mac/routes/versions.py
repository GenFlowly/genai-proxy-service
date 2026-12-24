"""The versioning routes for every kind of item (VersioningActivity):
/versioning/{type}/{entityId}/draft|versions|versions/{version}|restore|commit.
A kind the proxy versions that the engine keeps no adapter for (memories) is
left to the app (ENGINE_ROUTE_UNKNOWN)."""
import importlib

from fastapi import APIRouter, Request
from fastapi.responses import JSONResponse

from hosts.mac.routes import common

router = APIRouter(prefix=common.PREFIX)
_KINDS = ("agents", "instructions", "parts")


def _versions():
    from items import versions

    for name in _KINDS:
        try:
            importlib.import_module(f"items.{name}")
        except ModuleNotFoundError as missing:
            if missing.name != f"items.{name}":
                raise
    return versions


def _left_to_the_app(type_: str):
    versions = _versions()
    if type_ in versions.PROXY_TYPE_NAMES and type_ not in versions.ADAPTERS:
        from hosts.mac.routes import ROUTE_UNKNOWN

        return JSONResponse({"code": ROUTE_UNKNOWN}, status_code=404)
    return None


@router.get("/versioning/{type_}/{entity_id}/versions")
async def history(type_: str, entity_id: str, request: Request):
    versions = _versions()
    ident = common.identity(request)
    return _left_to_the_app(type_) or await common.answer(
        versions.history, common.storage(), ident.partition, type_, entity_id,
        before=common.query(request, "before"), limit=common.query(request, "limit"))


@router.get("/versioning/{type_}/{entity_id}/versions/{version}")
async def one_version(type_: str, entity_id: str, version: str, request: Request):
    versions = _versions()
    ident = common.identity(request)
    return _left_to_the_app(type_) or await common.answer(
        versions.version, common.storage(), ident.partition, type_, entity_id, version)


@router.get("/versioning/{type_}/{entity_id}/draft")
async def draft(type_: str, entity_id: str, request: Request):
    versions = _versions()
    ident = common.identity(request)
    return _left_to_the_app(type_) or await common.answer(
        versions.draft, common.storage(), ident.partition, type_, entity_id)


@router.put("/versioning/{type_}/{entity_id}/draft")
async def save_draft(type_: str, entity_id: str, request: Request):
    versions = _versions()
    ident = common.identity(request)
    return _left_to_the_app(type_) or await common.answer(
        versions.save_draft, common.storage(), ident.partition, type_, entity_id, await common.body(request))


@router.delete("/versioning/{type_}/{entity_id}/draft")
async def discard_draft(type_: str, entity_id: str, request: Request):
    versions = _versions()
    ident = common.identity(request)
    return _left_to_the_app(type_) or await common.answer(
        versions.discard_draft, common.storage(), ident.partition, type_, entity_id, common.query(request, "rev"))


@router.post("/versioning/{type_}/{entity_id}/restore")
async def restore(type_: str, entity_id: str, request: Request):
    versions = _versions()
    ident = common.identity(request)
    return _left_to_the_app(type_) or await common.answer(
        versions.restore, common.storage(), ident.partition, type_, entity_id, await common.body(request))


@router.post("/versioning/{type_}/{entity_id}/commit")
async def commit(type_: str, entity_id: str, request: Request):
    versions = _versions()
    ident = common.identity(request)
    return _left_to_the_app(type_) or await common.answer(
        versions.commit_draft, common.storage(), ident.partition, type_, entity_id, await common.body(request),
        author_id=ident.partition)
