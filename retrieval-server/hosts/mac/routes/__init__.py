"""The item routes on the API socket, one module per feature.

Each module in MODULES exposes `router`, an APIRouter under /api/v1 in the
proxy's shapes. Add a module with one line, kept in alphabetical order. A
/api/v1 path no module answers gets 404 ENGINE_ROUTE_UNKNOWN, so the Electron
relay can fall back.
"""
import importlib

from fastapi import FastAPI
from fastapi.responses import JSONResponse

MODULES = [
    "attachments",
    "keys",
    "memory",
    "models",
    "onboard",
    "search",
    "voice",
]

ROUTE_UNKNOWN = "ENGINE_ROUTE_UNKNOWN"
_METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE"]


def include(app: FastAPI) -> None:
    for name in MODULES:
        app.include_router(importlib.import_module(f"{__name__}.{name}").router)

    @app.api_route("/api/v1/{rest:path}", methods=_METHODS, include_in_schema=False)
    async def unknown(rest: str):
        return JSONResponse({"code": ROUTE_UNKNOWN}, status_code=404)
