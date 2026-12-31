"""The sidecar's API on its Unix socket: control routes for the supervisor and
the proxy's /api/v1 turn routes. Every request passes the token check first
(auth.AuthMiddleware); until durable runs are up, turn routes answer 503
ENGINE_STARTING with Retry-After."""
import asyncio
import contextlib
import logging
import os
import time

from fastapi import FastAPI, HTTPException, Request
from fastapi.responses import JSONResponse

from hosts.mac import at_work, auth, exit_codes, routes, turns

logger = logging.getLogger(__name__)

RETRY_AFTER_MS = 1000
SAVED_WAIT_S = 10
# Below what the app waits for it (desktop-app/src/engine/partitions.ts).
ERASE_WAIT_S = 30


class State:
    def __init__(self):
        self.boot_task: asyncio.Task | None = None
        self.boot_error: str | None = None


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

    # The first added is the innermost: a middleware("http") would make a group of what `receive` raises.
    app.add_middleware(at_work.CallsAtWork)

    @app.middleware("http")
    async def starting(request: Request, call_next):
        if request.url.path.startswith("/api/") and not _ready():
            return JSONResponse({"code": "ENGINE_STARTING", "retryAfterMs": RETRY_AFTER_MS}, status_code=503,
                                headers={"Retry-After": str(max(1, RETRY_AFTER_MS // 1000))})
        return await call_next(request)

    @app.get("/engine/health")
    async def health():
        import durable_runtime
        from hosts.mac import removals, search

        return {
            "version": version,
            "ready": _ready(),
            "modelLoaded": search.model_ready(),
            "pendingRuns": await durable_runtime.pending_runs() if _ready() else 0,
            **({"removalOpen": True} if removals.is_open() else {}),
            **({"error": state.boot_error} if state.boot_error else {}),
        }

    @app.get("/engine/version")
    async def engine_version():
        return {"version": version}

    @app.post("/engine/partitions/attach")
    async def attach_partition(request: Request):
        body = await request.json()
        source, target = body.get("from"), body.get("to")
        if not _partition_id(source) or not _partition_id(target) or source == target:
            return JSONResponse({"code": "INVALID_BODY"}, status_code=400)
        return await _partition_change(lambda store: store.attach_partition(source, target), before=lambda: _nothing_writes_for(source))

    @app.delete("/engine/partitions/{account_id}")
    async def remove_partition(account_id: str):
        if not _partition_id(account_id):
            return JSONResponse({"code": "INVALID_BODY"}, status_code=400)
        return await _partition_change(lambda store: _remove(store, account_id), around=lambda: _leaving(account_id), after=_erase)

    @app.get("/engine/partitions/erased")
    async def erased():
        """Once the removed rows can't be read in the file any more (cleanup.erase), or after ERASE_WAIT_S: a big
        file takes its time, it goes on, and what an exit cuts off is done at the next start."""
        if _erasing is not None:
            await asyncio.wait({_erasing}, timeout=ERASE_WAIT_S)
        return {"erased": _erasing is None or _erasing.done()}

    @app.get("/engine/partitions/{account_id}/counts")
    async def partition_counts(account_id: str):
        """What the partition holds here; of an account also `onlyHere`, how much of it the cloud
        doesn't have (null: this Mac can't tell)."""
        import ports
        from hosts.mac import partitions
        from hosts.mac.sync import engine, only_here

        if not _partition_id(account_id):
            return JSONResponse({"code": "INVALID_BODY"}, status_code=400)
        if not _ready():
            return _starting()
        storage = ports.installed("storage")
        counted = await asyncio.to_thread(partitions.counts, storage, account_id)
        if account_id not in engine.UNSYNCED_PARTITIONS:
            counted["onlyHere"] = await asyncio.to_thread(only_here.answer, storage, account_id)
        return counted

    @app.get("/engine/partitions/{account_id}/keys-in-cloud")
    async def partition_keys_in_cloud(account_id: str, ask: bool = False):
        import ports
        from hosts.mac.sync import keys

        if not _partition_id(account_id):
            return JSONResponse({"code": "INVALID_BODY"}, status_code=400)
        if not _ready():
            return _starting()
        # Before the rows are read: an answer that comes meanwhile is of what they say then.
        answered = await keys.answered_now(account_id) if ask else keys.answered(account_id)
        return {"answered": answered, "keys": await asyncio.to_thread(keys.in_cloud, ports.installed("storage"), account_id)}

    @app.post("/engine/partitions/{account_id}/keys-quiet")
    async def partition_keys_quiet(account_id: str):
        from hosts.mac.sync import keys as cloud_keys

        if not _partition_id(account_id):
            return JSONResponse({"code": "INVALID_BODY"}, status_code=400)
        return {"quiet": True} if await cloud_keys.quiet() else _starting()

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

    @app.get("/engine/partitions/{account_id}/key-address/{vendor}")
    async def partition_key_address(account_id: str, vendor: str):
        from hosts.mac.sync import keys as cloud_keys

        if not _partition_id(account_id) or not _vendor_key("vectordb", vendor):
            return JSONResponse({"code": "INVALID_BODY"}, status_code=400)
        if not _ready():
            return _starting()
        return {"address": await cloud_keys.address_of(account_id, vendor)}

    @app.get("/engine/partitions/{account_id}/connector-keys")
    async def partition_connector_keys(account_id: str):
        import ports
        from hosts.mac.sync import settings

        if not _partition_id(account_id):
            return JSONResponse({"code": "INVALID_BODY"}, status_code=400)
        if not _ready():
            return _starting()
        return {"connectorKeys": await asyncio.to_thread(settings.connector_keys, ports.installed("storage"), account_id)}

    @app.post("/engine/partitions/{account_id}/connectors/{connector_id}/call")
    async def partition_connector_call(account_id: str, connector_id: str, request: Request):
        """A coding run's call of the account's connector (connector_calls.py); Electron's MCP bridge only."""
        from hosts.mac import connector_calls

        try:
            body = await request.json()
        except ValueError:
            body = None
        ticket = request.headers.get("x-engine-ticket")
        if (not _partition_id(account_id) or not connector_id or not isinstance(body, dict)
                or not isinstance(body.get("tool"), str) or not isinstance(body.get("arguments", {}), dict)
                or (ticket is not None and not _ticket(ticket))):
            return JSONResponse({"code": "INVALID_BODY"}, status_code=400)
        if not _ready():
            return _starting()
        try:
            return await connector_calls.call(account_id, connector_id, body["tool"], body.get("arguments") or {}, ticket)
        except connector_calls.NotFound as e:
            return JSONResponse({"code": e.code}, status_code=404)

    app.include_router(turns.router)
    from hosts.mac.sync import routes as sync_routes

    app.include_router(sync_routes.router)
    routes.include(app)
    return auth.AuthMiddleware(app, auth.Verifier(token))


_partition_lock = asyncio.Lock()
_erasing: asyncio.Task | None = None


def _vendor_key(namespace, vendor) -> bool:
    from hosts.mac import keys

    return isinstance(namespace, str) and namespace in keys.NAMESPACES and isinstance(vendor, str) and vendor.isidentifier()


def _partition_id(value) -> bool:
    import re

    return isinstance(value, str) and bool(re.match(r"^[A-Za-z0-9_-]{1,128}$", value))


def _ticket(value: str) -> bool:
    """A call ticket goes back on the gateway's requests as a header: printable ASCII, no space."""
    import re

    return bool(re.fullmatch(r"[!-~]{1,256}", value))


def _starting() -> JSONResponse:
    return JSONResponse({"code": "ENGINE_STARTING", "retryAfterMs": RETRY_AFTER_MS}, status_code=503,
                        headers={"Retry-After": str(max(1, RETRY_AFTER_MS // 1000))})


async def _written(partition: str) -> bool:
    """Whether the partition's calls and every reply have written what they had to, after SAVED_WAIT_S at most."""
    until = time.monotonic() + SAVED_WAIT_S
    if not await at_work.written(partition, SAVED_WAIT_S):
        return False
    saving = turns.savers()
    return not saving or not (await asyncio.wait(saving, timeout=max(0.0, until - time.monotonic())))[1]


@contextlib.asynccontextmanager
async def _leaving(account_id: str):
    """What still writes for an account ends before its rows go: the sync, a call of the page, a reply that is being
    saved (both waited for) and learning from it. Nothing begins for it meanwhile. A reply that isn't saved in time
    holds the removal up, as does a run that a turn started just before."""
    import durable_runtime
    from hosts.mac import memory, sync

    # The calls before the sync: its end may be what one of them waits for.
    with at_work.leaving(account_id):
        async with sync.leaving(account_id):
            if not await _written(account_id):
                raise HTTPException(status_code=409, detail={"code": "PARTITION_BUSY"})
            await memory.learner().leave(account_id)
            if await durable_runtime.pending_runs() > 0:
                raise HTTPException(status_code=409, detail={"code": "PARTITION_BUSY"})
            yield


async def _nothing_writes_for(partition: str) -> bool:
    """Whether a partition's rows may move: what still writes for it names it, and wouldn't find them any more.
    A reply is never left behind, so one that isn't saved in time holds the move up. A title is only waited for,
    and learning is ended: the chat's next turn learns what it hadn't yet. A run started during the wait
    holds the move up as any other does."""
    import durable_runtime
    from hosts.mac import chat, memory

    if not await _written(partition):
        return False
    await chat.titled(SAVED_WAIT_S)
    await memory.learner().leave(partition)
    return await durable_runtime.pending_runs() == 0


def _remove(store, account_id: str) -> dict:
    from hosts.mac import config, removals

    out = store.remove_partition(account_id)
    if (launch := config.current()) is not None:
        removals.settle(store, launch.data_dir, account_id)
    return out


def _erase() -> None:
    """The deleted rows leave the file as well, which the app waits for once it is signed out (`/engine/partitions/erased`)."""
    from hosts.mac import cleanup

    global _erasing
    _erasing = asyncio.create_task(cleanup.erase())


async def _partition_change(change, before=None, around=contextlib.nullcontext, after=None):
    """Attach and remove rewrite or delete every row of a partition, so they wait
    for no run: a pending run's input, checkpoints and reply name its partition.
    `before` is awaited once nothing is pending, and says whether the change can be made. The change is
    made inside `around`, and `after` is called once it is."""
    import durable_runtime
    import ports

    if not _ready():
        return _starting()
    async with _partition_lock:
        # Writing the file anew keeps every other writer out.
        if _erasing is not None:
            await asyncio.wait({_erasing}, timeout=ERASE_WAIT_S)
        if await durable_runtime.pending_runs() > 0:
            return JSONResponse({"code": "PARTITION_BUSY"}, status_code=409)
        if before is not None and not await before():
            return JSONResponse({"code": "PARTITION_BUSY"}, status_code=409)
        async with around():
            out = await asyncio.to_thread(change, ports.installed("storage"))
        if after is not None:
            after()
        return out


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
        asyncio.get_running_loop().call_later(0.5, os._exit, exit_codes.STARTUP)
