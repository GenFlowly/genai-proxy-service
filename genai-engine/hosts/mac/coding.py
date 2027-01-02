"""The Mac's coding binding: a Coding agent step's job runs in Electron's
runner, reached over the host socket (ports/coding.py).

  POST /coding/jobs                    start: the job record   -> {"jobId"}
  GET  /coding/jobs/{id}/events?from=n SSE, `id:` = seq; `event:` names the kind:
       event    data = one CLI event, as the runner posts events today
       question data = the question, as the runner posts it today
       finish   data = {"result": {...}}           (the stream then ends)
       fail     data = {"code", "params"}          (the stream then ends)
  POST /coding/jobs/{id}/answer        {"requestId", "reply", "selections"}
  POST /coding/jobs/{id}/stop
  GET  /coding/jobs/{id}               the record and its diff

A job is kept in the coding_jobs table so a replayed step (after a crash)
finds the job it created, and a watcher per open job turns its events into the
run's activity, its questions into awaiting_input and its end into the run's
resume message, exactly as the cloud's runner routes do.
"""
import asyncio
import contextvars
import json
import logging
import time
from typing import Awaitable, Callable, Optional

from graph.coding_preferences import LEVELS, capped_preference  # noqa: F401
from hosts.mac.config import env_int
from ports import clock

logger = logging.getLogger(__name__)

# A finished job's diff is kept in chunks this long, as the Build store kept it (localJobApi.ts DIFF_CHUNK_CHARS).
DIFF_CHUNK_CHARS = env_int("ENGINE_CODING_DIFF_CHUNK_CHARS", 256 * 1024)

QUEUED, RUNNING, FINISHED, FAILED, STOPPED = "queued", "running", "finished", "failed", "stopped"
ENDED = frozenset({FINISHED, FAILED, STOPPED})
DISCONNECTED_CODE = "CODING_AGENT_DISCONNECTED"
RESULT_FIELDS = ("finalAnswer", "exitStatus", "usage", "git", "filesChanged", "diffTruncated")
_RECONNECT_DELAYS = (0.5, 1, 2, 5, 10)
APP_TAKES_S = 10.0  # how long the app may take over a stop or an answer

_event_listener: Optional[Callable[[dict, list[dict]], Awaitable[None]]] = None
_question_listener: Optional[Callable[[dict, dict], Awaitable[None]]] = None
_watchers: dict[str, asyncio.Task] = {}


class JobNotFound(Exception):
    pass


class TurnTaken(Exception):
    pass


class JobNotRunning(Exception):
    def __init__(self, status: str):
        super().__init__(status)
        self.status = status


def set_event_listener(listener) -> None:
    global _event_listener
    _event_listener = listener


def set_question_listener(listener) -> None:
    global _question_listener
    _question_listener = listener


def _db():
    from hosts.mac import storage

    return storage.database()


def _host():
    from hosts.mac import hostclient

    return hostclient.host().shared()


def _view(row) -> dict:
    record = json.loads(row["record"])
    return {**record, "status": row["status"], "lastSeq": int(row["last_seq"])}


def _row(job_id: str):
    return _db().conn().execute("SELECT * FROM coding_jobs WHERE job_id = ?", (job_id,)).fetchone()


def _mark(account_id: str, table: str, pk: str) -> None:
    """The sync client hears a job row written (hosts/mac/sync): the record, an event or a diff chunk. Called inside
    that write, so no row is kept without its mark, which is all that sends it up."""
    from hosts.mac import sync

    sync.changed(account_id, table, pk)


def events_of(db, job_id: str, from_seq: int = 1) -> list[dict]:
    rows = db.conn().execute("SELECT seq, event FROM coding_job_events WHERE job_id = ? AND seq >= ? ORDER BY seq",
                             (job_id, from_seq)).fetchall()
    return [{"seq": int(r["seq"]), "event": json.loads(r["event"])} for r in rows]


def diff_chunks_of(db, job_id: str) -> list[dict]:
    rows = db.conn().execute("SELECT chunk, text FROM coding_job_diffs WHERE job_id = ? ORDER BY chunk", (job_id,)).fetchall()
    return [{"chunk": int(r["chunk"]), "text": r["text"]} for r in rows]


async def get_job(customer_id: str, job_id: str, runner_id: Optional[str] = None) -> Optional[dict]:
    row = await asyncio.to_thread(_row, job_id)
    if row is None or row["account_id"] != customer_id:
        return None
    return _view(row)


async def is_online(customer_id: str, runner_id: Optional[str]) -> bool:
    """The runner is the Mac app this sidecar belongs to: there whenever the sidecar is."""
    return bool(runner_id)


async def create_job(customer_id: str, run_id: str, node_id: str, runner_id: str, settings: dict,
                     prompt: str, preferences: Optional[dict] = None, job_id: Optional[str] = None,
                     turn_key: Optional[str] = None, instructions: Optional[dict] = None) -> dict:
    import uuid

    job_id = job_id or f"job_{uuid.uuid4().hex}"
    record = {
        "jobId": job_id, "runId": run_id, "nodeId": node_id, "status": QUEUED, "settings": settings or {},
        "prompt": prompt or "", "preferences": preferences, "lastSeq": 0, "createdAt": clock.now_iso(),
        "startedAt": None, "endedAt": None, "errorCode": None,
        # Only named: the app reads its text from the store, so a job can't bring one of its own.
        **({"instructionId": instructions["id"], "instructionVersion": instructions["version"]} if instructions else {}),
    }

    def insert(conn):
        conn.execute(
            "INSERT INTO coding_jobs (job_id, account_id, run_id, node_id, status, record, turn_key)"
            " VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING",
            (job_id, customer_id, run_id, node_id, QUEUED, json.dumps(record), turn_key))
        row = conn.execute("SELECT * FROM coding_jobs WHERE job_id = ?", (job_id,)).fetchone()
        if row is not None:
            _mark(customer_id, "coding_jobs", job_id)
        return row

    row = await asyncio.to_thread(_db().write, insert)
    if row is None:
        raise TurnTaken(turn_key or "")
    await _send_to_runner(_view(row))
    _watch(job_id)
    return _view(row)


async def _send_to_runner(record: dict) -> None:
    response = await _host().post("/coding/jobs", json=record)
    response.raise_for_status()


async def stop_job(customer_id: str, job_id: str) -> Optional[dict]:
    row = await asyncio.to_thread(_row, job_id)
    if row is None or row["account_id"] != customer_id or row["status"] in ENDED:
        return None
    await _end(job_id, STOPPED)
    try:
        await _post_as(customer_id, f"/coding/jobs/{job_id}/stop")
    except Exception:
        logger.warning("Could not tell the runner to stop job %s", job_id, exc_info=True)
    return _view(await asyncio.to_thread(_row, job_id))


async def _post_as(account_id: str, path: str, **kw):
    """A stop or an answer: the app takes it at once, and until it has, the page's call holds the account's
    removal up (at_work.py)."""
    from ports import partition

    with partition.use(account_id):
        return await _host().post(path, timeout=APP_TAKES_S, **kw)


async def stop_run_jobs(run_id: str) -> list[str]:
    rows = await asyncio.to_thread(lambda: _db().conn().execute(
        "SELECT job_id, account_id FROM coding_jobs WHERE run_id = ? AND status IN (?, ?)",
        (run_id, QUEUED, RUNNING)).fetchall())
    stopped = []
    for row in rows:
        if await stop_job(row["account_id"], row["job_id"]) is not None:
            stopped.append(row["job_id"])
    return stopped


async def answer_question(run_id: str, request_id: Optional[str], reply: str,
                          selections: Optional[list] = None) -> bool:
    """The person's answer to the run's open question. The question stays open
    until the runner has taken the answer (a 2xx), so a failed delivery can be
    sent again."""
    def find():
        rows = _db().conn().execute(
            "SELECT job_id, account_id, question FROM coding_jobs WHERE run_id = ? AND question IS NOT NULL"
            " ORDER BY updated_at DESC", (run_id,)).fetchall()
        for row in rows:
            question = json.loads(row["question"])
            if request_id is None or str(question.get("request_id")) == request_id:
                return row["job_id"], row["account_id"], question
        return None

    found = await asyncio.to_thread(find)
    if found is None:
        return False
    job_id, account_id, question = found
    body = {"requestId": question.get("request_id"), "reply": reply, "selections": selections}
    response = await _post_as(account_id, f"/coding/jobs/{job_id}/answer", json=body)
    response.raise_for_status()
    await asyncio.to_thread(_db().write, lambda conn: conn.execute(
        "UPDATE coding_jobs SET question = NULL WHERE job_id = ? AND question = ?",
        (job_id, json.dumps(question))))
    return True


async def publish_events(job: dict, events: list[dict]) -> None:
    if events and _event_listener is not None:
        try:
            await _event_listener(job, events)
        except Exception:
            logger.exception("Could not add job %s's events to run %s", job.get("jobId"), job.get("runId"))


async def publish_question(job: dict, request: dict) -> None:
    if _question_listener is not None:
        try:
            await _question_listener(job, request)
        except Exception:
            logger.exception("Could not ask about job %s (run %s)", job.get("jobId"), job.get("runId"))


async def _end(job_id: str, status: str, code: Optional[str] = None, result: Optional[dict] = None,
               params: Optional[dict] = None) -> None:
    """The job ended: the record takes the status and (finished) the result's fields as the
    cloud's recordEnd keeps them, the diff beside it in chunks."""
    outcome = {k: v for k, v in (result or {}).items() if k in RESULT_FIELDS}
    if params:
        outcome["errorParams"] = params
    diff = result.get("diff") if result and isinstance(result.get("diff"), str) else ""
    chunks = [diff[at:at + DIFF_CHUNK_CHARS] for at in range(0, len(diff), DIFF_CHUNK_CHARS)]

    def end(conn):
        row = conn.execute("SELECT record, account_id FROM coding_jobs WHERE job_id = ?", (job_id,)).fetchone()
        record = {**json.loads(row["record"]), **outcome, "status": status, "endedAt": clock.now_iso(), "errorCode": code}
        cur = conn.execute("UPDATE coding_jobs SET status = ?, record = ?, question = NULL,"
                           " updated_at = CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER) WHERE job_id = ? AND status NOT IN"
                           " ('finished', 'failed', 'stopped')", (status, json.dumps(record), job_id))
        if cur.rowcount:
            conn.executemany("INSERT OR IGNORE INTO coding_job_diffs (job_id, chunk, account_id, text) VALUES (?, ?, ?, ?)",
                             [(job_id, i, row["account_id"], text) for i, text in enumerate(chunks)])
            _mark(row["account_id"], "coding_jobs", job_id)
            for i in range(len(chunks)):
                _mark(row["account_id"], "coding_job_diffs", f"{job_id}#{i}")

    await asyncio.to_thread(_db().write, end)


async def _notify_run(run_id: str, message: dict) -> None:
    """Tells a run how its job ended, once: DBOS keeps the message by its key, read or not, and takes no second."""
    from dbos import DBOS

    try:
        await DBOS.send_async(run_id, message, topic="resume", idempotency_key=f"end:{message['coding_job']}")
    except Exception:
        logger.exception("Could not tell run %s about its coding job", run_id)


def _watch(job_id: str) -> None:
    task = _watchers.get(job_id)
    if task is None or task.done():
        # In a context of its own: a task made in the run's workflow is part of it for DBOS, which would
        # number the job's end (_notify_run) among the run's steps, and no replay makes that step again.
        _watchers[job_id] = asyncio.create_task(_watcher(job_id), name=f"coding-job-{job_id}", context=contextvars.Context())


async def resume_watchers() -> None:
    rows = await asyncio.to_thread(lambda: _db().conn().execute(
        "SELECT job_id FROM coding_jobs WHERE status IN (?, ?)", (QUEUED, RUNNING)).fetchall())
    for row in rows:
        _watch(row["job_id"])
    await _tell_waiting_runs()


async def _tell_waiting_runs() -> None:
    """A stop of the engine between a job's end and the word of it leaves its run waiting until the step's time
    limit. So every run that isn't over is told of its ended jobs again (_notify_run: one that was told isn't)."""
    rows = await asyncio.to_thread(lambda: _db().conn().execute(
        "SELECT j.* FROM coding_jobs j JOIN workflow_status w ON w.workflow_uuid = j.run_id"
        " WHERE j.status IN (?, ?) AND w.status IN ('PENDING', 'ENQUEUED')", (FINISHED, FAILED)).fetchall())
    for row in rows:
        record = json.loads(row["record"])
        message = {"coding_job": row["job_id"], "status": row["status"]}
        if row["status"] == FINISHED:
            diff = "".join(c["text"] for c in await asyncio.to_thread(diff_chunks_of, _db(), row["job_id"]))
            message["result"] = {**{k: record[k] for k in RESULT_FIELDS if k in record}, "diff": diff}
        else:
            message.update(code=record.get("errorCode"), params=record.get("errorParams") or {})
        await _notify_run(row["run_id"], message)


async def stop_watchers() -> None:
    tasks = list(_watchers.values())
    _watchers.clear()
    for task in tasks:
        task.cancel()
    for task in tasks:
        try:
            await task
        except (asyncio.CancelledError, Exception):
            pass


async def _watcher(job_id: str) -> None:
    from ports import partition

    first = await asyncio.to_thread(_row, job_id)
    if first is None:
        return
    partition.set(first["account_id"])
    attempt = 0
    while True:
        row = await asyncio.to_thread(_row, job_id)
        if row is None or row["status"] in ENDED:
            return
        try:
            ended = await _follow(row)
            if ended:
                return
            attempt = 0
        except asyncio.CancelledError:
            raise
        except _RunnerLostJob:
            await _fail(row, DISCONNECTED_CODE, {})
            return
        except Exception as e:
            logger.info("Coding job %s: event stream dropped (%s); reconnecting", job_id, type(e).__name__)
        await asyncio.sleep(_RECONNECT_DELAYS[min(attempt, len(_RECONNECT_DELAYS) - 1)])
        attempt += 1


class _RunnerLostJob(Exception):
    pass


async def _follow(row) -> bool:
    """Follow the job's SSE stream from its last seq. True when the job ended."""
    job_id = row["job_id"]
    last = int(row["last_seq"])
    async with _host().stream("GET", f"/coding/jobs/{job_id}/events", params={"from": last}) as response:
        if response.status_code == 404:
            if row["status"] == QUEUED and time.time() * 1000 - row["updated_at"] < 60_000:
                await _send_to_runner(_view(row))
                return False
            raise _RunnerLostJob(job_id)
        response.raise_for_status()
        kind, seq, data = "message", None, []
        async for line in response.aiter_lines():
            if line == "":
                if data:
                    if await _dispatch(job_id, kind, seq, "\n".join(data)):
                        return True
                kind, seq, data = "message", None, []
                continue
            if line.startswith(":"):
                continue
            field, _, value = line.partition(":")
            value = value[1:] if value.startswith(" ") else value
            if field == "event":
                kind = value
            elif field == "id":
                seq = int(value) if value.lstrip("-").isdigit() else None
            elif field == "data":
                data.append(value)
    return False


async def _dispatch(job_id: str, kind: str, seq: Optional[int], data: str) -> bool:
    row = await asyncio.to_thread(_row, job_id)
    if row is None or row["status"] in ENDED:
        return True
    if seq is not None and seq <= int(row["last_seq"]):
        return False
    payload = json.loads(data) if data else {}
    job = _view(row)
    if kind in ("event", "message"):
        if seq is not None:
            def keep(conn):
                conn.execute("INSERT OR IGNORE INTO coding_job_events (job_id, seq, account_id, event) VALUES (?, ?, ?, ?)",
                             (job_id, seq, row["account_id"], json.dumps(payload)))
                _mark(row["account_id"], "coding_job_events", f"{job_id}#{seq}")

            await asyncio.to_thread(_db().write, keep)
        await _advance(job_id, seq, RUNNING)
        await publish_events({**job, "status": RUNNING}, [payload])
        return False
    if kind == "question":
        request_id = payload.get("request_id") or payload.get("requestId") or f"cq_{seq}"
        question = {**payload, "request_id": request_id}
        await asyncio.to_thread(_db().write, lambda conn: conn.execute(
            "UPDATE coding_jobs SET question = ?, updated_at = CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER)"
            " WHERE job_id = ?", (json.dumps(question), job_id)))
        await _advance(job_id, seq, RUNNING)
        await publish_question(job, question)
        return False
    if kind == "finish":
        await _advance(job_id, seq, RUNNING)
        await _end(job_id, FINISHED, result=payload.get("result") if isinstance(payload.get("result"), dict) else None)
        await _notify_run(row["run_id"], {"coding_job": job_id, "status": FINISHED,
                                          "result": payload.get("result") or {}})
        return True
    if kind == "fail":
        await _advance(job_id, seq, RUNNING)
        await _fail(row, payload.get("code") or "CODING_AGENT_FAILED", payload.get("params") or {})
        return True
    logger.info("Coding job %s: ignored an event of kind %s", job_id, kind)
    return False


async def _advance(job_id: str, seq: Optional[int], status: str) -> None:
    def advance(conn):
        conn.execute(
            "UPDATE coding_jobs SET last_seq = MAX(last_seq, ?), status = CASE WHEN status = 'queued' THEN ?"
            " ELSE status END, updated_at = CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER) WHERE job_id = ?",
            (seq if seq is not None else 0, status, job_id))

    await asyncio.to_thread(_db().write, advance)


async def _fail(row, code: str, params: dict) -> None:
    await _end(row["job_id"], FAILED, code, params=params)
    await _notify_run(row["run_id"], {"coding_job": row["job_id"], "status": FAILED, "code": code,
                                      "params": params})
