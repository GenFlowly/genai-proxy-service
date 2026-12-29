"""The engine's turn route in the cloud (I-9 rule 11, UA-584): the proxy
authenticates the caller, applies the consent gate and relays the web app's
request body here with the identity as headers; the answer is the same
NDJSON stream and X-* headers the Kotlin path gives. Reachable only over
Fly's private network, like /runs.

  POST /turns/generate-text-stream   X-Customer-Id, X-Client-App?, X-Runner-Id? (signed, service_auth)
  POST /turns/generate-text
  GET  /turns/runs/{run_id}/stream?fromSeq=
"""
import asyncio
import json
import logging
import re
import uuid
from typing import Optional

from fastapi import APIRouter, Request
from fastapi.responses import JSONResponse, StreamingResponse

import service_auth
from routes import attachment_keys

logger = logging.getLogger(__name__)

router = APIRouter(prefix="/turns")

ENGINE_RUN_PREFIX = "eng_"
# The run's id for the proxy, which cancels by it and never passes it on.
RUN_ID_HEADER = "X-Engine-Run-Id"
_CUSTOMER_ID = re.compile(r"^[A-Za-z0-9_.@:-]{1,128}$")
# The proxy's constants of the same names.
MAX_TURN_FIELD_CHARS = 200
MAX_TURN_MODELS = 50
_store = None
_answering: set[asyncio.Task] = set()  # held so that none is collected before its models have answered


def store():
    global _store
    if _store is None:
        from turn_store import DynamoTurnStore

        _store = DynamoTurnStore()
    return _store


def engine_run_id(customer_id: str) -> str:
    """The proxy's EngineRuns id: the owner is in it, so the proxy checks reattach and resume by id."""
    return f"{ENGINE_RUN_PREFIX}{customer_id}_{uuid.uuid4().hex}"


def _identity(request: Request):
    from turn_semantics.turn import Identity

    signed = service_auth.identity(request)
    if signed is None or not _CUSTOMER_ID.match(signed.customer_id):
        return None
    return Identity(signed.customer_id, client_app=signed.client_app or None, runner_id=signed.runner_id or None)


def _refused(status: int, code: str) -> JSONResponse:
    return JSONResponse({"code": code}, status_code=status)


async def _body(request: Request) -> Optional[dict]:
    try:
        body = await request.json()
    except ValueError:
        return None
    return body if isinstance(body, dict) else None


def _ready() -> bool:
    import durable_runtime

    return durable_runtime.is_ready()


def _check_lengths(body: dict, ai_config: dict) -> None:
    """The proxy's GenerationRequestValidator.validateLengths: what a message
    keeps besides its content is also in the proxy's message index."""
    from turn_semantics.turn import TurnRefused

    prompt = body.get("prompt") if isinstance(body.get("prompt"), dict) else {}
    kept = {**{f: ai_config.get(f) for f in ("aiVendor", "model", "thinkingLevel")},
            **{f: prompt.get(f) for f in ("instructionId", "instructionVersion")},
            "selectedResponseId": body.get("selectedResponseId")}
    for field, value in kept.items():
        if len(str(value or "")) > MAX_TURN_FIELD_CHARS:
            raise TurnRefused(400, "GENERATION_FIELD_TOO_LONG", field=field, max=MAX_TURN_FIELD_CHARS)


async def _start(ident, body: dict, ai_config: dict, beside=None):
    from turn_semantics import cost
    from turn_semantics import turn as turns

    if isinstance(ai_config, dict):
        _check_lengths(body, ai_config)
    return await turns.start(store(), ident, body, ai_config, run_id=engine_run_id(ident.account_id),
                             rates=cost.overlaid(store().catalog_rates), beside=beside)


@router.post("/generate-text-stream")
async def generate_text_stream(request: Request):
    from turn_semantics import turn as turns

    ident = _identity(request)
    body = await _body(request)
    if ident is None or body is None:
        return _refused(400, "INVALID_REQUEST")
    if (unowned := attachment_keys.refused_code(ident.account_id, *attachment_keys.turn_body_keys(body))) is not None:
        return _refused(403, unowned)
    if not _ready():
        return _refused(503, "ENGINE_STARTING")
    try:
        started = await _start(ident, body, body.get("aiConfig") or {})
    except turns.TurnRefused as e:
        return JSONResponse(e.body(), status_code=e.status)
    return StreamingResponse(turns.stream(started.run_id, 0, request.is_disconnected),
                             media_type="text/plain; charset=utf-8",
                             headers={**started.headers(), RUN_ID_HEADER: started.run_id})


@router.post("/generate-text")
async def generate_text(request: Request):
    from turn_semantics import results
    from turn_semantics import turn as turns

    ident = _identity(request)
    body = await _body(request)
    if ident is None or body is None:
        return _refused(400, "INVALID_REQUEST")
    if (unowned := attachment_keys.refused_code(ident.account_id, *attachment_keys.turn_body_keys(body))) is not None:
        return _refused(403, unowned)
    configs = body.get("aiConfig") if isinstance(body.get("aiConfig"), list) else []
    if not configs:
        return _refused(400, "GENERATION_NO_AI_VENDOR")
    if len(configs) > MAX_TURN_MODELS:
        return JSONResponse(turns.TurnRefused(400, "GENERATION_TOO_MANY_MODELS", max=MAX_TURN_MODELS).body(), status_code=400)
    if not _ready():
        return _refused(503, "ENGINE_STARTING")
    try:
        first = await _start(ident, body, configs[0])
    except turns.TurnRefused as e:
        return JSONResponse(e.body(), status_code=e.status)
    answering = asyncio.create_task(
        results.answers(store(), first, body, configs[1:], lambda *model: _start(ident, *model)), name=f"answers-{first.run_id}")
    _answering.add(answering)
    answering.add_done_callback(_answering.discard)
    return StreamingResponse(_kept_open(answering), media_type="application/json", headers=first.headers())


async def _kept_open(answering: asyncio.Task):
    """The results as JSON, behind a space every KEEPALIVE_SEC until they are there: a connection that stays
    silent is closed on the way, and the proxy would run the turn again. Whoever leaves stops no model."""
    from turn_semantics import turn as turns

    done = False
    while not done:
        yield " "
        done, _ = await asyncio.wait({answering}, timeout=turns.KEEPALIVE_SEC)
    yield json.dumps({"results": answering.result()}, separators=(",", ":"))


@router.get("/runs/{run_id}/stream")
async def reattach(run_id: str, request: Request, fromSeq: int = 0):
    from turn_semantics import turn as turns

    ident = _identity(request)
    if ident is None or not run_id.startswith(f"{ENGINE_RUN_PREFIX}{ident.account_id}_"):
        return _refused(404, "GENERATION_RUN_NOT_FOUND")
    return StreamingResponse(turns.stream(run_id, max(0, fromSeq), request.is_disconnected),
                             media_type="text/plain; charset=utf-8",
                             headers={"Cache-Control": "no-cache, no-transform", "X-Accel-Buffering": "no"})
