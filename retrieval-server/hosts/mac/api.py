"""The sidecar's API on its Unix socket: control routes for the supervisor and
the proxy's /api/v1 turn routes. Every request passes the token check first
(auth.AuthMiddleware); until durable runs are up, turn routes answer 503
ENGINE_STARTING with Retry-After."""
import asyncio
import logging
import os

from fastapi import FastAPI, Request
from fastapi.responses import JSONResponse

from hosts.mac import auth, turns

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

    app.include_router(turns.router)
    return auth.AuthMiddleware(app, auth.Verifier(token))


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
