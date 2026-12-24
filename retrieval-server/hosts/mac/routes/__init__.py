"""The item routes on the API socket, one module per feature.

Each module in MODULES exposes `router`, an APIRouter under /api/v1 in the
proxy's shapes. Add a module with one line, kept in alphabetical order after
`search`, whose literal paths (/parts/search, /instructions/search) must be
registered before a module's parametrised ones (/parts/{part_id}) or FastAPI
answers them as that item. A /api/v1 path no module answers gets 404
ENGINE_ROUTE_UNKNOWN, so the Electron relay can fall back.
"""
import importlib

from fastapi import FastAPI, HTTPException, Request
from fastapi.exception_handlers import http_exception_handler
from fastapi.responses import JSONResponse

MODULES = [
    "search",
    "agents",
    "attachments",
    "coding_preferences",
    "connectors",
    "conversations",
    "instructions",
    "keys",
    "mcp_servers",
    "memory",
    "models",
    "onboard",
    "parts",
    "projects",
    "versions",
    "voice",
]

ROUTE_UNKNOWN = "ENGINE_ROUTE_UNKNOWN"
_METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE"]


def include(app: FastAPI) -> None:
    """The modules' routers, the fallback for any other /api/v1 path, and refusals
    raised as HTTPException(detail={"code", ...}) answered as that body."""
    @app.exception_handler(HTTPException)
    async def refusal(request: Request, exc: HTTPException):
        if isinstance(exc.detail, dict) and "code" in exc.detail:
            return JSONResponse(exc.detail, status_code=exc.status_code, headers=exc.headers)
        return await http_exception_handler(request, exc)

    for name in MODULES:
        app.include_router(importlib.import_module(f"{__name__}.{name}").router)

    @app.api_route("/api/v1/{rest:path}", methods=_METHODS, include_in_schema=False)
    async def unknown(rest: str):
        return JSONResponse({"code": ROUTE_UNKNOWN}, status_code=404)
