"""The proxy's turn routes on the Mac host (/api/v1, I-9 rule 12): the web
app's bodies in, the proxy's NDJSON frames and X-* headers out, a turn run on
the engine's durable /runs machinery.

The proxy-side semantics UA-584 moves into the engine (request validation,
conversation resolution, message ids, headers) are kept minimal here until
that module lands: a Chat turn creates or continues a conversation, stores the
user message and the reply, and streams the run.
"""
import asyncio
import json
import logging
import time
import uuid
from dataclasses import dataclass
from typing import Optional

from fastapi import APIRouter, HTTPException, Request
from fastapi.responses import JSONResponse, StreamingResponse

from hosts.mac import frames
from hosts.mac.identity import Identity, identity_of

logger = logging.getLogger(__name__)

router = APIRouter(prefix="/api/v1")

POLL_SEC = 0.25
KEEPALIVE_SEC = 15.0
RUNNER_ID = "mac"
_VENDOR_TO_PROVIDER = {"OPENAI": "openai", "CLAUDE": "anthropic", "ANTHROPIC": "anthropic", "GEMINI": "gemini",
                       "GOOGLE": "gemini", "GROK": "xai"}
_TERMINAL_STATES = {"SUCCESS", "ERROR", "CANCELLED", "RETRIES_EXCEEDED", "MAX_RECOVERY_ATTEMPTS_EXCEEDED"}
_finalizers: set[asyncio.Task] = set()


def message(status: int, code: str, **params) -> JSONResponse:
    return JSONResponse({"code": code, **({"params": params} if params else {})}, status_code=status)


def provider_of(ai_vendor: str) -> str:
    vendor = (ai_vendor or "").strip()
    return _VENDOR_TO_PROVIDER.get(vendor.upper(), vendor.lower())


def _storage():
    import ports

    return ports.installed("storage")


def _now_ms() -> int:
    return int(time.time() * 1000)


@dataclass
class Turn:
    run_id: str
    account_id: str
    conversation_id: str
    message_id: str
    response_message_id: str
    ai_vendor: str
    model: str
    instruction_id: str
    instruction_version: str


class TurnRefused(Exception):
    def __init__(self, status: int, code: str, **params):
        super().__init__(code)
        self.response = message(status, code, **params)


def _history(account_id: str, conversation_id: str, before_message_id: Optional[str]) -> list[dict]:
    store = _storage()
    rows = store.db.conn().execute(
        "SELECT body FROM items WHERE account_id = ? AND tbl = 'Message'"
        " AND json_extract(body, '$.conversationId') = ? ORDER BY json_extract(body, '$.createdAt'), pk",
        (account_id, conversation_id)).fetchall()
    history = []
    for row in rows:
        body = json.loads(row[0])
        if body.get("messageId") == before_message_id:
            break
        if body.get("status") == "pending" or not body.get("text"):
            continue
        history.append({"role": "user" if body.get("sender") == "user" else "assistant", "content": body["text"]})
    return history


def _attachments(prompt: dict, account_id: str) -> tuple[list[dict], list[dict]]:
    """The prompt's attachments as the engine's refs. A key outside the
    partition's own folder (<account>/...) is refused: the proxy checked
    ownership before, here the blob folder is shared by every account."""
    images, files = [], []
    for ref in prompt.get("attachments") or []:
        if not isinstance(ref, dict):
            continue
        key = ref.get("key") or ref.get("s3Key") or ref.get("attachmentKey")
        media_type = ref.get("mediaType") or ref.get("contentType") or "application/octet-stream"
        if not key:
            continue
        if not isinstance(key, str) or not key.startswith(f"{account_id}/") or ".." in key.split("/"):
            raise TurnRefused(404, "ATTACHMENT_NOT_FOUND")
        if media_type.startswith("image/"):
            images.append({"s3_key": key, "media_type": media_type})
        else:
            files.append({"s3_key": key, "media_type": media_type, "filename": ref.get("filename") or ref.get("name")})
    return images, files


async def start_turn(ident: Identity, body: dict, ai_config: dict) -> Turn:
    import runs

    prompt = body.get("prompt") if isinstance(body.get("prompt"), dict) else {}
    text = prompt.get("prompt") if isinstance(prompt.get("prompt"), str) else ""
    images, files = _attachments(prompt, ident.partition)
    if not text.strip() and not images and not files:
        raise TurnRefused(400, "GENERATION_EMPTY_PROMPT")
    vendor = ai_config.get("aiVendor") if isinstance(ai_config, dict) else None
    model = ai_config.get("model") if isinstance(ai_config, dict) else None
    if not isinstance(vendor, str) or not vendor:
        raise TurnRefused(400, "GENERATION_NO_AI_VENDOR")
    store = _storage()
    account = ident.partition
    test_run = bool(body.get("testRun"))
    conversation_id = body.get("conversationId") or ""
    now = _now_ms()
    if not test_run:
        if conversation_id:
            if await asyncio.to_thread(store.get_item, account, "Conversation",
                                       {"conversationId": conversation_id}) is None:
                raise TurnRefused(404, "CONVERSATION_NOT_FOUND")
        else:
            conversation_id = str(uuid.uuid4())
            await asyncio.to_thread(store.put_item, account, "Conversation", {
                "conversationId": conversation_id, "title": text.strip()[:80] or "New conversation",
                "projectId": body.get("projectId"), "createdAt": now, "updatedAt": now,
            })
    message_id = body.get("regenerateMessageId") or str(uuid.uuid4())
    response_message_id = str(uuid.uuid4())
    history = [] if test_run else await asyncio.to_thread(_history, account, conversation_id, message_id)
    if not test_run:
        if not body.get("regenerateMessageId"):
            await asyncio.to_thread(store.put_item, account, "Message", {
                "messageId": message_id, "conversationId": conversation_id, "sender": "user", "text": text,
                "createdAt": now, "attachments": prompt.get("attachments") or [],
            })
        await asyncio.to_thread(store.put_item, account, "Message", {
            "messageId": response_message_id, "conversationId": conversation_id, "sender": "ai",
            "parentMessageId": message_id, "aiVendor": vendor, "model": model, "text": "", "status": "pending",
            "createdAt": now + 1,
        })
    run_id = f"run_{uuid.uuid4().hex}"
    run_input = {
        "customer_id": account, "client": body.get("client") or "mac", "data_type": "text",
        "request_source": "conversation",
        "raw_data": {"query_data": text, "images": images, "files": files},
        "llm_provider": provider_of(vendor), "llm_model": model, "conversation_history": history,
        "agentic": True, "graph_id": body.get("agentId") or None,
        "thinking_level": ai_config.get("thinkingLevel") or None,
        "memory_enabled": False, "turn_id": None if body.get("regenerateMessageId") else message_id,
        "test_run": test_run, "runner_id": RUNNER_ID,
    }
    await asyncio.to_thread(store.db.write, lambda conn: conn.execute(
        "INSERT INTO runs (run_id, account_id, conversation_id, message_id, response_message_id, generation_id)"
        " VALUES (?, ?, ?, ?, ?, ?)",
        (run_id, account, conversation_id or None, message_id, response_message_id, body.get("generationId"))))
    await runs.start_run(run_id, run_input)
    turn = Turn(run_id, account, conversation_id, message_id, response_message_id, vendor, model or "",
                str(prompt.get("instructionId") or ""), str(prompt.get("instructionVersion") or ""))
    if not test_run:
        _keep(asyncio.create_task(_finalize(turn), name=f"finalize-{run_id}"))
    return turn


async def _status(run_id: str):
    from dbos import DBOS

    try:
        return await DBOS.get_workflow_status_async(run_id)
    except Exception:
        return None


def _keep(task: asyncio.Task) -> None:
    _finalizers.add(task)
    task.add_done_callback(_finalizers.discard)


async def resume_finalizers() -> int:
    """At launch: every reply still pending gets its finalizer again, so a
    restart (SIGKILL, SIGTERM, a crash) never leaves a reply empty. A run that
    ended while no finalizer ran is stored from its events at once."""
    rows = await asyncio.to_thread(lambda: _storage().db.conn().execute(
        "SELECT r.* FROM runs r JOIN items m ON m.account_id = r.account_id AND m.tbl = 'Message'"
        " AND m.pk = r.response_message_id WHERE json_extract(m.body, '$.status') = 'pending'").fetchall())
    for row in rows:
        turn = Turn(row["run_id"], row["account_id"], row["conversation_id"] or "", row["message_id"] or "",
                    row["response_message_id"], "", "", "", "")
        _keep(asyncio.create_task(_finalize(turn), name=f"finalize-{turn.run_id}"))
    return len(rows)


# How long a run may be unknown to DBOS (swept) with no terminal event before
# its pending reply is given up as interrupted.
_UNKNOWN_RUN_SEC = 10.0


async def _finalize(turn: Turn) -> dict:
    """Follow the run to its end, whoever watches it, and store the reply."""
    import run_events

    relay = frames.Relay()
    last = 0
    status = "ok"
    unknown = 0.0
    while True:
        rows = await run_events.read_since(turn.run_id, last)
        for row in rows:
            last = row["seq"]
            relay.feed(row["seq"], row["event"] or {})
        if relay.terminal is not None:
            break
        if not rows:
            st = await _status(turn.run_id)
            unknown = unknown + POLL_SEC if st is None else 0.0
            if unknown >= _UNKNOWN_RUN_SEC:
                status = "error"
                break
            if st is not None and st.status in _TERMINAL_STATES:
                status = "cancelled" if st.status == "CANCELLED" else "error"
                for row in await run_events.read_since(turn.run_id, last):
                    last = row["seq"]
                    relay.feed(row["seq"], row["event"] or {})
                break
            await asyncio.sleep(POLL_SEC)
    terminal = relay.terminal or {}
    if terminal.get("error"):
        status = "error"
    usage = relay.usage or {}
    changes = {
        "text": relay.text, "status": "error" if status == "error" else ("cancelled" if status == "cancelled" else "done"),
        "activityJson": json.dumps(relay.activity) if relay.activity else None,
        "inputTokens": usage.get("input_tokens"), "outputTokens": usage.get("output_tokens"),
        "error": frames.error_fields(terminal),
    }
    from hosts.mac import awake

    awake.ended(turn.run_id)
    await asyncio.to_thread(_storage().update_item, turn.account_id, "Message",
                            {"messageId": turn.response_message_id}, changes)
    await asyncio.to_thread(_storage().update_item, turn.account_id, "Conversation",
                            {"conversationId": turn.conversation_id}, {"updatedAt": _now_ms()})
    return {"text": relay.text, "usage": usage, "status": status}


async def relay_run(run_id: str, from_seq: int, request: Optional[Request]):
    """The run's frames from from_seq until it ends: the body of every turn stream."""
    import run_events

    yield " "
    try:
        clock = await run_events.elapsed_ms(run_id)
    except Exception:
        clock = None
    yield frames.run_frame(run_id, from_seq, clock)
    relay = frames.Relay(from_seq)
    relay.seq = from_seq
    last = from_seq
    quiet = 0.0
    parked = await run_events.awaiting_input(run_id)
    while True:
        if request is not None and await request.is_disconnected():
            return
        rows = await run_events.read_since(run_id, last)
        if rows:
            quiet = 0.0
            for row in rows:
                last = row["seq"]
                for out in relay.feed(row["seq"], row["event"] or {}):
                    yield out
                parked = "awaiting_input" in (row["event"] or {})
                if row["terminal"]:
                    yield relay.done()
                    return
            continue
        st = await _status(run_id)
        if st is not None and st.status in _TERMINAL_STATES:
            for row in await run_events.read_since(run_id, last):
                last = row["seq"]
                for out in relay.feed(row["seq"], row["event"] or {}):
                    yield out
            if st.status == "CANCELLED":
                yield relay.done("cancelled")
            elif relay.terminal is not None:
                yield relay.done()
            else:
                yield frames.frame("sr", relay.seq, v="interrupted")
                yield relay.done("error")
            return
        await asyncio.sleep(POLL_SEC)
        quiet += POLL_SEC
        if quiet >= KEEPALIVE_SEC:
            quiet = 0.0
            if parked:
                yield " "


def _turn_headers(turn: Turn) -> dict:
    headers = {
        "X-Conversation-Id": turn.conversation_id, "X-Message-Id": turn.message_id,
        "X-Response-Message-Id": turn.response_message_id, "X-Ai-Vendor": turn.ai_vendor,
        "Cache-Control": "no-cache, no-transform", "X-Accel-Buffering": "no",
    }
    if turn.instruction_id:
        headers["X-Instruction-Id"] = turn.instruction_id
        if turn.instruction_version:
            headers["X-Instruction-Version"] = turn.instruction_version
    return headers


@router.post("/generate-text-stream")
async def generate_text_stream(request: Request):
    ident = identity_of(request)
    body = await _json(request)
    try:
        turn = await start_turn(ident, body, body.get("aiConfig") or {})
    except TurnRefused as e:
        return e.response
    return StreamingResponse(relay_run(turn.run_id, 0, request), media_type="text/plain; charset=utf-8",
                             headers=_turn_headers(turn))


@router.post("/generate-text")
async def generate_text(request: Request):
    ident = identity_of(request)
    body = await _json(request)
    configs = body.get("aiConfig") if isinstance(body.get("aiConfig"), list) else []
    if not configs:
        return message(400, "GENERATION_NO_AI_VENDOR")
    out = []
    for config in configs:
        try:
            turn = await start_turn(ident, body, config)
        except TurnRefused as e:
            return e.response
        result = await _finalize_of(turn)
        body = {**body, "conversationId": turn.conversation_id}
        out.append({"text": result["text"], "aiVendor": turn.ai_vendor, "messageId": turn.response_message_id,
                    "conversationId": turn.conversation_id,
                    "inputTokens": result["usage"].get("input_tokens"),
                    "outputTokens": result["usage"].get("output_tokens")})
    return out


async def _finalize_of(turn: Turn) -> dict:
    for task in list(_finalizers):
        if task.get_name() == f"finalize-{turn.run_id}":
            return await task
    return await _finalize(turn)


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
