"""The proxy's turn routes on the Mac host (/api/v1, I-9 rule 12): the web
app's bodies in, the proxy's NDJSON frames and X-* headers out, a turn run on
the engine's durable /runs machinery.

The turn itself is the engine's (engine/turn_semantics/turn.py), the same
code the cloud's /turns route runs: request checks, conversation resolution,
the proxy's message ids and rows, the thread within the model's budget, the
frames and the X-* headers.
"""
import asyncio
import json
import logging
import time
import uuid
from typing import Optional

from fastapi import APIRouter, HTTPException, Request
from fastapi.responses import JSONResponse, StreamingResponse

from hosts.mac import at_work
from hosts.mac.identity import NOT_SIGNED_IN, identity_of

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


async def _check_attachments(body: dict, account_id: str) -> None:
    """The turn's own attachments as the proxy's GenerationRequestValidator
    checks them, under the partition's own keys (routes/attachments.py); one a
    pull named and this Mac lacks is brought down first."""
    from hosts.mac.routes import attachments

    prompt = body.get("prompt") if isinstance(body.get("prompt"), dict) else {}
    await attachments.fetch_for_turn(prompt, account_id)
    attachments.check_turn(prompt, account_id)


def _awake_after(run_id: str) -> None:
    """The run stops counting as active once its reply's finalizer ends."""
    from turn_semantics import turn as turns

    from hosts.mac import awake

    task = turns._finalizers.get(run_id)
    if task is not None:
        task.add_done_callback(lambda _task: awake.ended(run_id))


async def start_turn(ident, body: dict, ai_config: dict, beside=None):
    """The engine's turn (turn_semantics.turn) on This Mac's partition, recorded
    in the runs table so cancel, reattach and a restart find it."""
    import asyncio

    from turn_semantics import turn as turns

    from hosts.mac import chat

    call = at_work.current()
    try:
        with call.waiting():
            await _check_attachments(body, ident.partition)
    except at_work.TurnedAway:
        raise turns.TurnRefused(409, NOT_SIGNED_IN)
    ai_config = ai_config if isinstance(ai_config, dict) else {}
    try:
        await asyncio.to_thread(chat.preflight, ident.partition, body, ai_config)
    except chat.KeyMissing as e:
        raise turns.TurnRefused(400, "MAC_VENDOR_KEY_MISSING", vendor=e.vendor)
    if ident.mode == "signedIn" and isinstance(body.get("conversationId"), str) and body["conversationId"]:
        from hosts.mac import sync

        try:
            with call.waiting():
                await sync.pull_before_turn(ident.partition, body["conversationId"])
        except at_work.TurnedAway:
            raise turns.TurnRefused(409, NOT_SIGNED_IN)
    run_id = f"run_{uuid.uuid4().hex}"
    started = await turns.start(_store(), turns.Identity(ident.partition, runner_id=RUNNER_ID), body,
                                ai_config, run_id=run_id, beside=beside)

    def record(conn):
        conn.execute(
            "INSERT INTO runs (run_id, account_id, conversation_id, message_id, response_message_id, generation_id)"
            " VALUES (?, ?, ?, ?, ?, ?)",
            (run_id, ident.partition, started.conversation_id or None, started.message_id,
             started.response_message_id, body.get("generationId")))
        # The run was already publishing while turns.start returned; events.publish
        # filed those first events under 'local' for want of this row.
        conn.execute("UPDATE run_events SET account_id = ? WHERE run_id = ?", (ident.partition, run_id))

    await asyncio.to_thread(_storage().db.write, record)
    _awake_after(run_id)
    if not body.get("conversationId") and started.conversation_id and not body.get("testRun"):
        from hosts.mac import keys

        prompt = body.get("prompt") if isinstance(body.get("prompt"), dict) else {}
        chat.title_after(turns._finalizers.get(run_id), ident.partition, started.conversation_id,
                         str(prompt.get("prompt") or ""), keys.gateway_vendor(str(ai_config.get("aiVendor") or "")),
                         str(ai_config.get("model") or ""))
    return started


def _unfinished_turns() -> list:
    """The turns whose reply was never written: their run is still in its
    conversation's pending runs (the proxy's PendingRun entry)."""
    from turn_semantics import turn as turns

    store = _storage()
    out = []
    for row in store.db.conn().execute("SELECT * FROM runs WHERE conversation_id IS NOT NULL").fetchall():
        conversation = store.get_item(row["account_id"], "Conversation", {"conversationId": row["conversation_id"]})
        entry = next((e for e in (conversation or {}).get("pendingRuns") or []
                      if e.split("\u001f")[1:2] == [row["run_id"]]), None)
        if entry is None:
            continue
        reply_id, _, vendor, model = (entry.split("\u001f") + ["", "", "", ""])[:4]
        user = store.get_item(row["account_id"], "Message", {"messageId": row["message_id"]}) or {}
        ai_config = (user.get("aiConfig") or [{"aiVendor": vendor, "model": model}])[0]
        out.append(turns.Turn(
            row["run_id"], row["account_id"], row["conversation_id"], row["message_id"], reply_id or
            row["response_message_id"], vendor, model, user.get("client") or turns.CLIENT_REACT_APP,
            user.get("previousMessageId"), str(user.get("instructionId") or ""),
            str(user.get("instructionVersion") or ""), system_prompt=str(user.get("systemPrompt") or ""), sequence=int(user.get("sequence") or 0) + 1,
            pending_entry=entry, ai_config=ai_config if isinstance(ai_config, dict) else {}))
    return out


async def resume_finalizers() -> int:
    """At launch: a turn whose reply was never written (a SIGKILL, a SIGTERM, a
    crash while it ran) gets its finalizer again, which writes the reply from
    the run's events once it ends."""
    import asyncio

    from turn_semantics import turn as turns

    pending = await asyncio.to_thread(_unfinished_turns)
    for turn in pending:
        if turn.run_id in turns._finalizers:
            continue
        turns.finalize_in_background(_store(), turn)
        _awake_after(turn.run_id)
    return len(pending)


MAX_SAVED_QUESTION_CHARS = 4000
_keepers: dict[str, asyncio.Task] = {}


def savers() -> list[asyncio.Task]:
    """What still writes of a run that has ended: its reply, and a Try it run's record."""
    from turn_semantics import turn as turns

    return [*turns._finalizers.values(), *_keepers.values()]


def keep_test_run(turn, graph_id: str, question: str) -> asyncio.Task:
    """A Try it run is kept with its agent once it ends (GenerationOrchestrator's
    testRunStore.save): the record the editor's run list shows, with the version it
    ran and whether that was the draft, and the detail with the response and the log."""
    from items import agents
    from turn_semantics import turn as turns

    storage = _storage()
    started_at, begun = turns.now_iso(), time.monotonic()
    version, draft = agents.test_run_version(storage, turn.account_id, graph_id)

    async def keep():
        collected, status = await turns.follow(turn.run_id)
        item = turns.reply_item(turn, collected, status, turns.cost.bundled_rates)
        activity = [json.loads(a) for a in collected.activity]
        end = next((a for a in reversed(activity) if a.get("type") == "turn.end"), None)
        duration = end.get("duration_ms") if end and isinstance(end.get("duration_ms"), int) else int(
            (time.monotonic() - begun) * 1000)
        run = {
            "id": f"{started_at}#{turn.run_id}", "graphId": graph_id,
            "question": question[:MAX_SAVED_QUESTION_CHARS], "version": version, "draft": draft,
            "vendor": turn.ai_vendor, "model": turn.model, "startedAt": started_at, "durationMs": duration,
            "status": "stopped" if status == "cancelled" else "failed" if status == "error" else "done",
            "inputTokens": item.get("inputTokens"), "outputTokens": item.get("outputTokens"),
            "costUsd": item.get("costUsd"),
        }
        detail = {"run": run, "response": collected.text, "activity": activity,
                  "error": (collected.error or {}).get("message"), "stopReason": item.get("stopReason")}
        await asyncio.to_thread(agents.save_test_run, storage, turn.account_id, detail)

    async def kept():
        try:
            await keep()
        except Exception:
            logger.warning("Try it run %s of agent %s was not kept", turn.run_id, graph_id, exc_info=True)

    task = asyncio.create_task(kept(), name=f"keep-test-run-{turn.run_id}")
    _keepers[turn.run_id] = task
    task.add_done_callback(lambda _t, rid=turn.run_id: _keepers.pop(rid, None))
    return task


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
    from turn_semantics import results
    from turn_semantics import turn as turns

    ident = identity_of(request)
    body = await _json(request)
    configs = body.get("aiConfig") if isinstance(body.get("aiConfig"), list) else []
    if not configs:
        return message(400, "GENERATION_NO_AI_VENDOR")
    try:
        first = await start_turn(ident, body, configs[0])
    except turns.TurnRefused as e:
        return JSONResponse(e.body(), status_code=e.status)
    call = at_work.current()

    async def start_next(*model):
        try:
            call.writes()
        except at_work.TurnedAway:
            raise turns.TurnRefused(409, NOT_SIGNED_IN)
        try:
            return await start_turn(ident, *model)
        finally:
            call.waits()

    call.waits()
    return {"results": await results.answers(_store(), first, body, configs[1:], start_next)}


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
    from hosts.mac import awake

    awake.ended(run_id)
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
