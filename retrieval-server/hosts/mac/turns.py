"""The proxy's turn routes on the Mac host (/api/v1, I-9 rule 12): the web
app's bodies in, the proxy's NDJSON frames and X-* headers out, a turn run on
the engine's durable /runs machinery.

The turn itself is the engine's (engine/turn_semantics/turn.py), the same
code the cloud's /turns route runs: request checks, conversation resolution,
the proxy's message ids and rows, the thread within the model's budget, the
frames and the X-* headers.
"""
import json
import logging
import uuid
from typing import Optional

from fastapi import APIRouter, HTTPException, Request
from fastapi.responses import JSONResponse, StreamingResponse

from hosts.mac.identity import identity_of

logger = logging.getLogger(__name__)

router = APIRouter(prefix="/api/v1")

RUNNER_ID = "mac"
_TERMINAL_STATES = {"SUCCESS", "ERROR", "CANCELLED", "RETRIES_EXCEEDED", "MAX_RECOVERY_ATTEMPTS_EXCEEDED"}


def message(status: int, code: str, **params) -> JSONResponse:
    return JSONResponse({"code": code, **({"params": params} if params else {})}, status_code=status)


def _storage():
    import ports

    return ports.installed("storage")


def _store():
    from turn_semantics.turn import PortTurnStore

    return PortTurnStore(_storage())


async def _status(run_id: str):
    from dbos import DBOS

    try:
        return await DBOS.get_workflow_status_async(run_id)
    except Exception:
        return None


async def start_turn(ident, body: dict, ai_config: dict):
    """The engine's turn (turn_semantics.turn) on This Mac's partition, recorded
    in the runs table so cancel and reattach find it."""
    import asyncio

    from turn_semantics import turn as turns

    run_id = f"run_{uuid.uuid4().hex}"
    started = await turns.start(_store(), turns.Identity(ident.partition, runner_id=RUNNER_ID), body,
                                ai_config if isinstance(ai_config, dict) else {}, run_id=run_id)
    await asyncio.to_thread(_storage().db.write, lambda conn: conn.execute(
        "INSERT INTO runs (run_id, account_id, conversation_id, message_id, response_message_id, generation_id)"
        " VALUES (?, ?, ?, ?, ?, ?)",
        (run_id, ident.partition, started.conversation_id or None, started.message_id,
         started.response_message_id, body.get("generationId"))))
    return started


def relay_run(run_id: str, from_seq: int, request: Optional[Request]):
    from turn_semantics import turn as turns

    return turns.stream(run_id, from_seq, request.is_disconnected if request is not None else None)


@router.post("/generate-text-stream")
async def generate_text_stream(request: Request):
    from turn_semantics.turn import TurnRefused

    ident = identity_of(request)
    body = await _json(request)
    try:
        turn = await start_turn(ident, body, body.get("aiConfig") or {})
    except TurnRefused as e:
        return JSONResponse(e.body(), status_code=e.status)
    return StreamingResponse(relay_run(turn.run_id, 0, request), media_type="text/plain; charset=utf-8",
                             headers=turn.headers())


@router.post("/generate-text")
async def generate_text(request: Request):
    from turn_semantics import turn as turns

    ident = identity_of(request)
    body = await _json(request)
    configs = body.get("aiConfig") if isinstance(body.get("aiConfig"), list) else []
    if not configs:
        return message(400, "GENERATION_NO_AI_VENDOR")
    out = []
    for config in configs:
        try:
            turn = await start_turn(ident, body, config)
        except turns.TurnRefused as e:
            return JSONResponse(e.body(), status_code=e.status)
        result = await turns.finalized(_store(), turn)
        body = {**body, "conversationId": turn.conversation_id}
        out.append({"text": result["text"], "aiVendor": turn.ai_vendor, "messageId": turn.response_message_id,
                    "conversationId": turn.conversation_id,
                    "inputTokens": result["usage"].get("input_tokens"),
                    "outputTokens": result["usage"].get("output_tokens")})
    return {"results": out}


def _run_row(account_id: str, run_id: str):
    return _storage().db.conn().execute("SELECT * FROM runs WHERE run_id = ? AND account_id = ?",
                                        (run_id, account_id)).fetchone()


@router.post("/generations/cancel")
async def cancel_generation(request: Request, responseMessageId: Optional[str] = None):
    ident = identity_of(request)
    if not responseMessageId:
        return message(400, "MISSING_PARAMETER", name="responseMessageId")
    row = _storage().db.conn().execute(
        "SELECT run_id FROM runs WHERE account_id = ? AND (response_message_id = ? OR generation_id = ?)"
        " ORDER BY created_at DESC LIMIT 1", (ident.partition, responseMessageId, responseMessageId)).fetchone()
    if row is None:
        return {"cancelled": False}
    run_id = row[0]
    st = await _status(run_id)
    if st is None or st.status in _TERMINAL_STATES:
        return {"cancelled": False}
    import coding_jobs
    import runs
    from dbos import DBOS

    await DBOS.cancel_workflow_async(run_id, cancel_children=True)
    runs.signal_cancel(run_id)
    try:
        await coding_jobs.stop_run_jobs(run_id)
    except Exception:
        logger.exception("Could not stop the coding jobs of run %s", run_id)
    return {"cancelled": True}


@router.get("/runs/{run_id}/stream")
async def reattach_run(run_id: str, request: Request, fromSeq: int = 0, conversationId: Optional[str] = None):
    ident = identity_of(request)
    row = _run_row(ident.partition, run_id)
    if row is None:
        return message(404, "GENERATION_RUN_NOT_FOUND")
    if conversationId and row["conversation_id"] and conversationId != row["conversation_id"]:
        return message(404, "GENERATION_RUN_NOT_FOUND")
    return StreamingResponse(relay_run(run_id, max(0, fromSeq), request), media_type="text/plain; charset=utf-8",
                             headers={"Cache-Control": "no-cache, no-transform", "X-Accel-Buffering": "no"})


@router.post("/runs/{run_id}/resume")
async def resume_run(run_id: str, request: Request, conversationId: Optional[str] = None):
    ident = identity_of(request)
    row = _run_row(ident.partition, run_id)
    if row is None:
        return message(404, "GENERATION_RUN_NOT_FOUND")
    st = await _status(run_id)
    if st is None or st.status in _TERMINAL_STATES:
        return message(404, "GENERATION_RUN_NOT_ACTIVE")
    raw = await request.body()
    try:
        body = json.loads(raw) if raw.strip() else {}
    except ValueError:
        return message(400, "INVALID_BODY")
    import coding_jobs
    from dbos import DBOS

    if isinstance(body, dict) and isinstance(body.get("reply"), str) and await coding_jobs.answer_question(
            run_id, body.get("request_id") if isinstance(body.get("request_id"), str) else None, body["reply"],
            body.get("selections") if isinstance(body.get("selections"), list) else None):
        return {"resumed": True}
    await DBOS.send_async(run_id, body, topic="resume")
    return {"resumed": True}


async def _json(request: Request) -> dict:
    try:
        body = await request.json()
    except ValueError:
        body = None
    if not isinstance(body, dict):
        raise HTTPException(status_code=400, detail={"code": "INVALID_BODY"})
    return body
