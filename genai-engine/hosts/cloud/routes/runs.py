"""
Durable agent-run API (see DURABLE_AGENTS_DBOS_PLAN §5.7). Separate from
/retrieve, which stays the stateless fast path.

  POST /runs                 start a durable run  -> {run_id}
  GET  /runs/{id}/stream     subscribe / reattach (SSE, replay-from-seq)
  POST /runs/{id}/resume     deliver client-tool results / human input (P2)
  POST /runs/{id}/cancel     cancel the workflow + drop its event channel
  GET  /runs/{id}            status / result (polling / rediscovery)

Every route acts for the signed customer (service_auth): a run is theirs when
its workflow input names them, and anyone else's answers 404 as an unknown
one does.

The stream tails run_events by polling (the Supabase pooler has no NOTIFY, P0),
so a reconnecting client passes ?from_seq=<last seq it saw> and we replay from
there, then keep tailing. Events are the SAME dict payloads /retrieve emits, so
the proxy's existing SSE→client mapping is unchanged.
"""
import asyncio
import json
import logging
import re
import threading
import uuid
from collections import OrderedDict

from fastapi import APIRouter, HTTPException, Request
from fastapi.responses import StreamingResponse

import coding_jobs
import durable_runtime
import event_writer
import run_events
import runs as runs_module
import service_auth
from encoding_library.observability import redact
from models import RunRequest
from routes import attachment_keys

logger = logging.getLogger(__name__)

router = APIRouter()

# Poll cadence for the reattach tail. Latency floor is bounded by this; kept
# small enough to feel live, large enough not to hammer the pooler.
_POLL_INTERVAL_SEC = 0.4
# Safety cap so a stuck/lost run never tails forever (a run that never publishes
# a terminal row and whose workflow status never goes terminal). A run waiting
# on the person is quiet for up to its resume timeout, so the cap outlasts that.
_STREAM_MAX_SEC = runs_module._RESUME_TIMEOUT_SEC + 5 * 60
# A run parked on the person sends an SSE comment this often, so no idle
# timeout between here and the client drops a reply that only waits. Only
# then: the proxy counts a comment as progress, so one from a stuck run would
# keep its reconnect window open forever.
_KEEPALIVE_SEC = 15
# How long DBOS may not know a run before its stream ends: a run swept after
# it ended is gone for good, a failed status read is not.
_UNKNOWN_RUN_SEC = 10
# DBOS workflow statuses that mean "no more events will ever come".
_TERMINAL_STATES = {
    "SUCCESS", "ERROR", "CANCELLED",
    "RETRIES_EXCEEDED", "MAX_RECOVERY_ATTEMPTS_EXCEEDED",
}

_SSE_HEADERS = {"Cache-Control": "no-cache", "X-Accel-Buffering": "no", "Connection": "keep-alive"}
# On a 503: this engine records no run now, and asked again it would only take longer to say so.
RUNS_AWAY_HEADER = "X-Engine-Runs-Away"
# A run's owner never changes, so it is looked up once per run and machine.
_OWNER_CACHE_SIZE = 10_000
_owners: OrderedDict[str, str] = OrderedDict()
_owners_lock = threading.Lock()


def names_run_of(customer_id: str, run_id: str, kind: str) -> bool:
    """Whether `run_id` is "<kind>_<customer>_<32 hex digits>": whose the run is stands in the id."""
    owner, _, unique = run_id.rpartition("_")
    return owner == f"{kind}_{customer_id}" and re.fullmatch("[0-9a-f]{32}", unique) is not None


def caller_may_name(customer_id: str, run_id: str) -> bool:
    """What the proxy may name a run it starts here: a test run's id (its TestRuns) names its customer. A chat's is
    "run_<32 hex digits>" and names nobody, for whoever reads the chat sees it: the run's row says whose it is."""
    return names_run_of(customer_id, run_id, "test") or re.fullmatch("run_[0-9a-f]{32}", run_id) is not None


def _require_ready() -> None:
    if not durable_runtime.is_ready():
        raise HTTPException(status_code=503, detail="durable runs are not available on this server")


def _runs_away() -> HTTPException:
    """No run can be recorded now, and the proxy doesn't wait for that: this engine answers nothing before it has
    started, so its database is away, or it has none."""
    return HTTPException(status_code=503, detail={"code": "ENGINE_RUNS_AWAY"}, headers={RUNS_AWAY_HEADER: "1"})


async def _owner(run_id: str):
    """owner_of, and None when it can't be read."""
    try:
        return await owner_of(run_id)
    except Exception:
        logger.warning("Run %s: could not read its owner", run_id, exc_info=True)
        return None


async def owner_of(run_id: str):
    """The customer a run was started for, from its workflow input; None when
    the run is unknown or its input names nobody."""
    with _owners_lock:
        if run_id in _owners:
            _owners.move_to_end(run_id)
            return _owners[run_id]
    from dbos import DBOS

    found = await DBOS.list_workflows_async(workflow_ids=[run_id], load_input=True, load_output=False)
    # A run the previous release stored was pickled; DBOS hands its input back unread, as text.
    inputs = found[0].input if found else None
    if not isinstance(inputs, dict):
        return None
    args, kwargs = inputs.get("args"), inputs.get("kwargs")
    args = args if isinstance(args, (list, tuple)) else ()
    kwargs = kwargs if isinstance(kwargs, dict) else {}
    run_input = args[1] if len(args) > 1 else kwargs.get("run_input")
    owner = run_input.get("customer_id") if isinstance(run_input, dict) else None
    if not isinstance(owner, str) or not owner:
        return None
    with _owners_lock:
        _owners[run_id] = owner
        while len(_owners) > _OWNER_CACHE_SIZE:
            _owners.popitem(last=False)
    return owner


async def _require_owner(run_id: str, request: Request) -> None:
    if service_auth.unsigned_without_customer(request):
        return
    customer = service_auth.require_customer(request)
    if await _owner(run_id) != customer:
        raise HTTPException(status_code=404, detail="run not found")


async def _status(run_id: str):
    """WorkflowStatus for a run, or None if unknown."""
    from dbos import DBOS

    try:
        handle = await DBOS.retrieve_workflow_async(run_id)
        return await handle.get_status()
    except Exception:
        return None


@router.post("/runs")
async def start_run(req: RunRequest, request: Request):
    """Start a durable run and return its id immediately; the run executes in
    the background (surviving crashes/redeploys) and is consumed via /stream."""
    req.customer_id = service_auth.require_customer(request, req.customer_id)
    attachment_keys.refuse_unowned(req.customer_id, *attachment_keys.request_keys(req))
    if req.run_id and not caller_may_name(req.customer_id, req.run_id):
        raise HTTPException(status_code=400, detail={"code": "RUN_ID_NOT_ALLOWED"})
    if not durable_runtime.is_ready() or not await runs_module.can_start():
        raise _runs_away()
    run_id = req.run_id or f"run_{uuid.uuid4().hex}"
    run_input = req.model_dump(exclude={"run_id"})
    try:
        await runs_module.start_run(run_id, run_input, within=runs_module.START_WAIT_SEC)
    except runs_module.StartGivenUp:
        raise _runs_away()
    except runs_module.RunIdTaken as e:
        # The customer's own run is this start, asked for again.
        if e.withdrawn or await _owner(run_id) != req.customer_id:
            raise HTTPException(status_code=409, detail={"code": "GENERATION_RUN_ID_TAKEN"})
    except Exception:
        logger.exception("Failed to start run %s", run_id)
        raise HTTPException(status_code=500, detail="could not start run")
    logger.info("Started durable run %s (customer=%s graph_id=%s)", run_id, req.customer_id, req.graph_id)
    return {"run_id": run_id}


@router.get("/runs/{run_id}/stream")
async def stream_run(run_id: str, request: Request, from_seq: int = 0):
    """Tail a run's events as SSE, replaying from `from_seq` (or the
    Last-Event-ID header) so a reconnect resumes exactly where it left off."""
    _require_ready()
    await _require_owner(run_id, request)

    # A browser EventSource auto-sends Last-Event-ID on reconnect; honor it.
    header_id = request.headers.get("last-event-id")
    start_seq = int(header_id) if (header_id and header_id.isdigit()) else from_seq

    async def gen():
        last = start_seq
        waited = 0.0
        quiet = 0.0
        unknown = 0.0
        try:
            parked = await run_events.awaiting_input(run_id)
        except Exception:
            logger.warning("Stream %s: could not read whether the run waits on the person", run_id, exc_info=True)
            parked = False
        # No `id:`: the clock is not a log event, so it never moves the seq.
        try:
            clock = await run_events.elapsed_ms(run_id)
        except Exception:
            logger.warning("Stream %s: could not read the run's clock", run_id, exc_info=True)
            clock = None
        yield f"data: {json.dumps({'clock_ms': clock})}\n\n"
        while True:
            if await request.is_disconnected():
                logger.info("Stream %s: client disconnected at seq=%s", run_id, last)
                return
            rows = await run_events.read_since(run_id, last)
            if rows:
                waited = 0.0
                quiet = 0.0
                for row in rows:
                    last = row["seq"]
                    parked = "awaiting_input" in (row["event"] or {})
                    yield f"id: {row['seq']}\ndata: {json.dumps(row['event'])}\n\n"
                    if row["terminal"]:
                        yield "data: [DONE]\n\n"
                        return
                continue
            # No new events: stop if the workflow is finished (covers a crash
            # that never wrote a terminal row) or if we've tailed too long.
            st = await _status(run_id)
            unknown = unknown + _POLL_INTERVAL_SEC if st is None else 0.0
            if unknown >= _UNKNOWN_RUN_SEC:
                logger.warning("Stream %s: the run is unknown to DBOS, closing", run_id)
                yield "data: [DONE]\n\n"
                return
            if st is not None and st.status in _TERMINAL_STATES:
                # One last drain in case events landed between read and status.
                for row in await run_events.read_since(run_id, last):
                    last = row["seq"]
                    yield f"id: {row['seq']}\ndata: {json.dumps(row['event'])}\n\n"
                yield "data: [DONE]\n\n"
                return
            waited += _POLL_INTERVAL_SEC
            if waited >= _STREAM_MAX_SEC:
                logger.warning("Stream %s: max duration reached, closing", run_id)
                yield "data: [DONE]\n\n"
                return
            await asyncio.sleep(_POLL_INTERVAL_SEC)
            quiet += _POLL_INTERVAL_SEC
            if quiet >= _KEEPALIVE_SEC:
                quiet = 0.0
                if parked:
                    yield ": keepalive\n\n"

    return StreamingResponse(gen(), media_type="text/event-stream", headers=_SSE_HEADERS)


@router.post("/runs/{run_id}/resume")
async def resume_run(run_id: str, body: dict, request: Request):
    """Deliver client-tool results / human input to a waiting run. The in-graph
    interrupt()/recv side lands in P2; this endpoint wires the durable delivery
    channel (DBOS.send) now so the proxy contract is stable."""
    _require_ready()
    await _require_owner(run_id, request)
    from dbos import DBOS

    st = await _status(run_id)
    if st is None:
        raise HTTPException(status_code=404, detail="run not found")
    # A reply while a Coding agent step waits answers the coding agent's open question (UA-480);
    # the step's own wait takes no replies.
    if isinstance(body.get("reply"), str) and await coding_jobs.answer_question(
            run_id, body.get("request_id") if isinstance(body.get("request_id"), str) else None,
            body["reply"], body.get("selections") if isinstance(body.get("selections"), list) else None):
        logger.info("Answered a coding question of run %s", run_id)
        return {"run_id": run_id, "status": "resume_delivered"}
    try:
        await DBOS.send_async(run_id, body, topic="resume")
    except Exception:
        logger.exception("Failed to deliver resume to run %s", run_id)
        raise HTTPException(status_code=500, detail="could not resume run")
    return {"run_id": run_id, "status": "resume_delivered"}


@router.post("/runs/{run_id}/cancel")
async def cancel_run(run_id: str, request: Request):
    """Cancel the workflow and drop its event channel."""
    _require_ready()
    await _require_owner(run_id, request)
    from dbos import DBOS

    st = await _status(run_id)
    if st is None:
        raise HTTPException(status_code=404, detail="run not found")
    try:
        # The sync cancel_workflow raises inside a running event loop.
        # cancel_children: spawn_agent's subagents run as child workflows;
        # without it they would keep calling (and billing) the vendor.
        await DBOS.cancel_workflow_async(run_id, cancel_children=True)
    except Exception:
        logger.exception("Failed to cancel run %s", run_id)
        raise HTTPException(status_code=500, detail="could not cancel run")
    runs_module.signal_cancel(run_id)
    try:
        stopped = await coding_jobs.stop_run_jobs(run_id)
        if stopped:
            logger.info("Stopped coding job(s) %s of cancelled run %s", ", ".join(stopped), run_id)
    except Exception:
        logger.exception("Could not stop the coding jobs of run %s", run_id)
    # The events go once no more come and the reply that this process saves has all of them.
    await event_writer.stop(run_id)
    from turn_semantics import turn as turns

    await turns.read_to_its_end(run_id)
    await run_events.delete_run(run_id)
    logger.info("Cancelled durable run %s", run_id)
    return {"run_id": run_id, "status": "cancelled"}


@router.get("/runs/{run_id}")
async def get_run(run_id: str, request: Request):
    """Status/result for polling or rediscovery after a page reload."""
    _require_ready()
    await _require_owner(run_id, request)
    st = await _status(run_id)
    if st is None:
        raise HTTPException(status_code=404, detail="run not found")
    out = {
        "run_id": run_id,
        "status": st.status,
        "created_at": st.created_at,
        "updated_at": st.updated_at,
        "last_seq": await run_events.latest_seq(run_id),
    }
    if st.status == "SUCCESS":
        from dbos import DBOS
        try:
            out["result"] = await DBOS.get_result_async(run_id)
        except Exception:
            logger.exception("run %s SUCCESS but result fetch failed", run_id)
    elif st.status in _TERMINAL_STATES:
        out["error"] = _error_text(st.error)
    return out


def _error_text(error) -> str | None:
    """The persisted error as redacted text. DBOS hands back the unpickled
    exception, and an SDK's exception carries the request it sent, headers
    included, which FastAPI's encoder would otherwise walk into the response."""
    if error is None:
        return None
    if isinstance(error, BaseException):
        error = f"{type(error).__name__}: {error}"
    return redact(str(error)) or type(error).__name__
