from fastapi import Depends, FastAPI

from routes.retrieve import router as retrieve_router
from routes.runs import router as runs_router

app = FastAPI(lifespan=lifespan)


@app.middleware("http")
async def request_id_middleware(request, call_next):
    return await call_next(request)


# ruleid: fastapi-router-without-identity
app.include_router(retrieve_router)
if runs_router is not None:
    # ruleid: fastapi-router-without-identity
    app.include_router(runs_router)
# ok: fastapi-router-without-identity
app.include_router(runs_router, dependencies=[Depends(require_service_identity)])


# ok: fastapi-router-without-identity
@app.get("/health")
async def health():
    return {"status": "healthy"}


# ruleid: fastapi-router-without-identity
@app.post("/keys/rewrap")
async def rewrap(body: dict):
    return body


def create_cloud_app(settings):
    cloud = FastAPI()
    # ok: fastapi-router-without-identity
    cloud.include_router(retrieve_router)
    cloud.add_middleware(ServiceAuthMiddleware, verifier=settings.verifier)
    return cloud


def create_app(token):
    app = FastAPI()

    # ok: fastapi-router-without-identity
    @app.get("/engine/version")
    async def engine_version():
        return {"version": "1"}

    # ok: fastapi-router-without-identity
    app.include_router(turns.router)
    return auth.AuthMiddleware(app, auth.Verifier(token))


def create_debug_app():
    debug = FastAPI()
    debug.add_middleware(CORSMiddleware, allow_origins=["*"])
    # ruleid: fastapi-router-without-identity
    debug.include_router(retrieve_router)
    return debug


def include(app):
    # ok: fastapi-router-without-identity
    app.include_router(importlib.import_module("hosts.mac.routes.notes").router)
