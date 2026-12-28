"""The sidecar's API on its Unix socket: control routes for the supervisor and
the proxy's /api/v1 turn routes. Every request passes the token check first
(auth.AuthMiddleware); until durable runs are up, turn routes answer 503
ENGINE_STARTING with Retry-After."""
import asyncio
import logging
import os

from fastapi import FastAPI, HTTPException, Request
from fastapi.responses import JSONResponse

from hosts.mac import auth, routes, turns

logger = logging.getLogger(__name__)

RETRY_AFTER_MS = 1000
EXIT_BOOT_FAILED = 70  # __main__.EXIT_STARTUP


class State:
    def __init__(self):
        self.boot_task: asyncio.Task | None = None
        self.boot_error: str | None = None
        self.embedder = None


def create_app(token: bytes, *, boot=None, shutdown=None, version: str) -> auth.AuthMiddleware:
    state = State()

    async def lifespan(app):
        if boot is not None:
            state.boot_task = asyncio.create_task(_boot(boot, state))
        yield
        if state.boot_task is not None and not state.boot_task.done():
            state.boot_task.cancel()
        if shutdown is not None:
            await shutdown()

    app = FastAPI(lifespan=lifespan, openapi_url=None, docs_url=None, redoc_url=None)
    app.state.engine = state

    @app.exception_handler(HTTPException)
    async def refusal(request: Request, error: HTTPException):
        body = error.detail if isinstance(error.detail, dict) else {"code": "INVALID_BODY"}
        return JSONResponse(body, status_code=error.status_code, headers=error.headers)

    @app.middleware("http")
    async def starting(request: Request, call_next):
        if request.url.path.startswith("/api/") and not _ready():
            return JSONResponse({"code": "ENGINE_STARTING", "retryAfterMs": RETRY_AFTER_MS}, status_code=503,
                                headers={"Retry-After": str(max(1, RETRY_AFTER_MS // 1000))})
        return await call_next(request)

    @app.get("/engine/health")
    async def health():
        import durable_runtime

        return {
            "version": version,
            "ready": _ready(),
            "modelLoaded": bool(state.embedder is not None and state.embedder.loaded),
            "pendingRuns": await durable_runtime.pending_runs() if _ready() else 0,
            **({"error": state.boot_error} if state.boot_error else {}),
        }

    @app.get("/engine/version")
    async def engine_version():
        return {"version": version}

    @app.post("/engine/partitions/attach")
    async def attach_partition(request: Request):
        body = await request.json()
        source, target = body.get("from"), body.get("to")
        staying = body.get("staying") or []
        if (not _partition_id(source) or not _partition_id(target) or source == target or not isinstance(staying, list)
                or not all(isinstance(key, dict) and _vendor_key(key.get("namespace"), key.get("vendor")) for key in staying)):
            return JSONResponse({"code": "INVALID_BODY"}, status_code=400)
        from hosts.mac import keys

        names = [keys._key_name(key["namespace"], key["vendor"]) for key in staying]
        response = await _partition_change(lambda store: store.attach_partition(source, target, names))
        if not isinstance(response, JSONResponse):
            from hosts.mac import sync

            sync.after_attach(target)
        return response

    @app.delete("/engine/partitions/{account_id}")
    async def remove_partition(account_id: str):
        if not _partition_id(account_id):
            return JSONResponse({"code": "INVALID_BODY"}, status_code=400)
        return await _partition_change(lambda store: store.remove_partition(account_id))

    @app.get("/engine/partitions/{account_id}/counts")
    async def partition_counts(account_id: str):
        import ports
        from hosts.mac import partitions

        if not _partition_id(account_id):
            return JSONResponse({"code": "INVALID_BODY"}, status_code=400)
        if not _ready():
            return _starting()
        return await asyncio.to_thread(partitions.counts, ports.installed("storage"), account_id)

    @app.get("/engine/partitions/{account_id}/keys-in-cloud")
    async def partition_keys_in_cloud(account_id: str):
        import ports
        from hosts.mac.sync import keys

        if not _partition_id(account_id):
            return JSONResponse({"code": "INVALID_BODY"}, status_code=400)
        if not _ready():
            return _starting()
        its = await asyncio.to_thread(keys.in_cloud, ports.installed("storage"), account_id)
        return _starting() if its is None else {"keys": its}

    @app.get("/engine/partitions/{account_id}/vendor-keys")
    async def partition_vendor_keys(account_id: str):
        import ports
        from hosts.mac.sync import keys

        if not _partition_id(account_id):
            return JSONResponse({"code": "INVALID_BODY"}, status_code=400)
        if not _ready():
            return _starting()
        return {"keys": await asyncio.to_thread(keys.named, ports.installed("storage"), account_id)}

    @app.post("/engine/partitions/{account_id}/key-set")
    async def partition_key_set(account_id: str, request: Request):
        from hosts.mac.sync import keys as cloud_keys

        body = await request.json()
        namespace, vendor = (body.get("namespace"), body.get("vendor")) if isinstance(body, dict) else (None, None)
        if not _partition_id(account_id) or not _vendor_key(namespace, vendor):
            return JSONResponse({"code": "INVALID_BODY"}, status_code=400)
        if not _ready():
            return _starting()
        return {"set": True} if await cloud_keys.set_here(account_id, namespace, vendor) else _starting()

    app.include_router(turns.router)
    from hosts.mac.sync import routes as sync_routes

    app.include_router(sync_routes.router)
    routes.include(app)
    return auth.AuthMiddleware(app, auth.Verifier(token))


_partition_lock = asyncio.Lock()


def _vendor_key(namespace, vendor) -> bool:
    from hosts.mac import keys

    return isinstance(namespace, str) and namespace in keys.NAMESPACES and isinstance(vendor, str) and vendor.isidentifier()


def _partition_id(value) -> bool:
    import re

    return isinstance(value, str) and bool(re.match(r"^[A-Za-z0-9_-]{1,128}$", value))


def _starting() -> JSONResponse:
    return JSONResponse({"code": "ENGINE_STARTING", "retryAfterMs": RETRY_AFTER_MS}, status_code=503,
                        headers={"Retry-After": str(max(1, RETRY_AFTER_MS // 1000))})


async def _partition_change(change):
    """Attach and remove rewrite or delete every row of a partition, so they wait
    for no run: a pending run's input, checkpoints and reply name its partition."""
    import durable_runtime
    import ports

    if not _ready():
        return _starting()
    async with _partition_lock:
        if await durable_runtime.pending_runs() > 0:
            return JSONResponse({"code": "PARTITION_BUSY"}, status_code=409)
        return await asyncio.to_thread(change, ports.installed("storage"))


def _ready() -> bool:
    import durable_runtime

    return durable_runtime.is_ready()


async def _boot(boot, state: State) -> None:
    try:
        await boot(state)
    except asyncio.CancelledError:
        raise
    except Exception as e:
        state.boot_error = type(e).__name__
        logger.exception("The engine could not start; exiting so the supervisor restarts it")
        asyncio.get_running_loop().call_later(0.5, os._exit, EXIT_BOOT_FAILED)
