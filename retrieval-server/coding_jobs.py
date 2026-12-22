"""
Coding jobs: a Coding agent step's work, handed to the Mac app that started its run.

A Mac app's runner registers and sends a heartbeat. When a run reaches a Coding agent
step, the step creates a job for that run's runner and pauses (graph/nodes/coding_agent);
the runner claims the job with a long poll, sends the CLI's events in numbered batches,
and finishes or fails it. Finishing or failing sends the result to the paused run over
the same DBOS channel /runs/{id}/resume uses, which resumes it.

The tables live in the run database next to run_events and share its pool. Events
themselves are kept by the proxy in DynamoDB (the audit record); here a job only keeps
the last sequence number it accepted, which is what makes a resent batch harmless and
a batch with a gap refused.

Every call is scoped by customer_id and, for a runner's own calls, by runner_id: a job
or runner of another account or Mac is simply not found.

A job holds the step's prompt and the runner's whole result, diff included, so it lives no
longer than its run: the run cleanup (run_cleanup) deletes it with the run's other rows. The
proxy's deletions remove jobs sooner: a chat's (whoever ran them), a test run's, and an
account's, whose runners go too (delete_conversation_jobs, delete_run_jobs, delete_customer).
"""
import asyncio
import logging
import uuid
from typing import Awaitable, Callable, Optional

from psycopg.types.json import Json

logger = logging.getLogger(__name__)

RUNNERS_TABLE = "coding_runners"
JOBS_TABLE = "coding_jobs"
QUESTIONS_TABLE = "coding_questions"

# A runner without a heartbeat for this long is offline, and its jobs fail.
OFFLINE_AFTER_SEC = 120
# How often the sweep looks for jobs whose runner went offline.
SWEEP_INTERVAL_SEC = 30
# How often a waiting runner's long poll looks for a new job.
_CLAIM_POLL_SEC = 0.5
# A stopped or failed job is reported to its runner's heartbeats for this long.
_STOP_NOTICE_SEC = 600
# A job handed out this long ago, with no event yet, that its runner says it doesn't hold was
# lost on the way (the app quit while its long poll was open): it goes back in the queue.
LOST_HANDOFF_SEC = 30
_NOT_SENT = object()

QUEUED, RUNNING, FINISHED, FAILED, STOPPED = "queued", "running", "finished", "failed", "stopped"
# A question's states: asked and open, answered by the person, or withdrawn because the job ended.
ANSWERED, WITHDRAWN = "answered", "withdrawn"
# How often a runner's long poll for an answer looks again.
_ANSWER_POLL_SEC = 0.5
ENDED = frozenset({FINISHED, FAILED, STOPPED})
_ALLOWED = {
    QUEUED: {RUNNING, FAILED, STOPPED},
    RUNNING: {FINISHED, FAILED, STOPPED},
}

DISCONNECTED_CODE = "CODING_AGENT_DISCONNECTED"
STOPPED_CODE = "CODING_AGENT_STOPPED"

# What a coding agent may do, from least to most (the proxy's CodingLevel).
LEVELS = ("read", "edit", "edit_and_run")

# One statement per call: the pooler connections use prepared statements, which hold only one.
_CREATE_STATEMENTS = (
    f"""
    CREATE TABLE IF NOT EXISTS {RUNNERS_TABLE} (
        customer_id    TEXT        NOT NULL,
        runner_id      TEXT        NOT NULL,
        device_name    TEXT,
        app_version    TEXT,
        adapters       JSONB       NOT NULL DEFAULT '[]'::jsonb,
        registered_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
        last_heartbeat TIMESTAMPTZ NOT NULL DEFAULT now(),
        PRIMARY KEY (customer_id, runner_id)
    )
    """,
    f"""
    CREATE TABLE IF NOT EXISTS {JOBS_TABLE} (
        job_id       TEXT        PRIMARY KEY,
        customer_id  TEXT        NOT NULL,
        run_id       TEXT        NOT NULL,
        node_id      TEXT        NOT NULL,
        runner_id    TEXT        NOT NULL,
        status       TEXT        NOT NULL,
        settings     JSONB       NOT NULL DEFAULT '{{}}'::jsonb,
        prompt       TEXT        NOT NULL DEFAULT '',
        preferences  JSONB,
        result       JSONB,
        error_code   TEXT,
        error_params JSONB,
        last_seq     BIGINT      NOT NULL DEFAULT 0,
        created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
        started_at   TIMESTAMPTZ,
        ended_at     TIMESTAMPTZ
    )
    """,
    f"""
    CREATE INDEX IF NOT EXISTS {JOBS_TABLE}_runner_status ON {JOBS_TABLE} (customer_id, runner_id, status)
    """,
    f"""
    CREATE INDEX IF NOT EXISTS {JOBS_TABLE}_status ON {JOBS_TABLE} (status)
    """,
    # A chat turn sent to several models starts one run per model; a coding step does its work
    # once per turn: the turn, step and pass key at most one job (UA-172).
    f"""
    ALTER TABLE {JOBS_TABLE} ADD COLUMN IF NOT EXISTS turn_key TEXT
    """,
    f"""
    CREATE UNIQUE INDEX IF NOT EXISTS {JOBS_TABLE}_turn_key ON {JOBS_TABLE} (customer_id, turn_key) WHERE turn_key IS NOT NULL
    """,
    # Deleting a chat deletes its jobs, and the run cleanup deletes a run's jobs with it.
    f"""
    CREATE INDEX IF NOT EXISTS {JOBS_TABLE}_conversation ON {JOBS_TABLE} ((preferences->>'conversationId'))
    WHERE preferences->>'conversationId' IS NOT NULL
    """,
    f"""
    CREATE INDEX IF NOT EXISTS {JOBS_TABLE}_run ON {JOBS_TABLE} (run_id)
    """,
    # A question the coding agent asked the person mid-run (UA-480): the run shows it as its
    # awaiting_input, the answer comes back through POST /runs/{id}/resume, and the runner polls
    # for it. A job that ends withdraws what it still asked.
    f"""
    CREATE TABLE IF NOT EXISTS {QUESTIONS_TABLE} (
        question_id  TEXT        PRIMARY KEY,
        job_id       TEXT        NOT NULL,
        customer_id  TEXT        NOT NULL,
        run_id       TEXT        NOT NULL,
        runner_id    TEXT        NOT NULL,
        request_id   TEXT        NOT NULL,
        request      JSONB       NOT NULL,
        status       TEXT        NOT NULL,
        reply        TEXT,
        selections   JSONB,
        asked_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
        answered_at  TIMESTAMPTZ
    )
    """,
    f"""
    CREATE INDEX IF NOT EXISTS {QUESTIONS_TABLE}_run_status ON {QUESTIONS_TABLE} (run_id, status, asked_at)
    """,
    f"""
    CREATE INDEX IF NOT EXISTS {QUESTIONS_TABLE}_job ON {QUESTIONS_TABLE} (job_id)
    """,
)

_pool = None
# Sends a message to a paused run: (run_id, message). DBOS.send_async in production.
_notify_run: Optional[Callable[[str, dict], Awaitable[None]]] = None
# Adds a batch's new events to the run, so the thinking panel shows them live. The Coding
# agent step registers it (graph/nodes/coding_agent), since it owns the step's activity.
_event_listener: Optional[Callable[[dict, list[dict]], Awaitable[None]]] = None
# Puts a question in front of the person as the run's awaiting_input (durable_runtime registers it).
_question_listener: Optional[Callable[[dict, dict], Awaitable[None]]] = None


def set_event_listener(listener: Optional[Callable[[dict, list[dict]], Awaitable[None]]]) -> None:
    global _event_listener
    _event_listener = listener


def set_question_listener(listener: Optional[Callable[[dict, dict], Awaitable[None]]]) -> None:
    global _question_listener
    _question_listener = listener


async def publish_question(job: dict, request: dict) -> None:
    if _question_listener is not None:
        try:
            await _question_listener(job, request)
        except Exception:
            logger.exception("Could not put job %s's question in front of the person (run %s)", job.get("jobId"), job.get("runId"))


async def publish_events(job: dict, events: list[dict]) -> None:
    if events and _event_listener is not None:
        try:
            await _event_listener(job, events)
        except Exception:
            # The events are already kept (the proxy wrote them first); the live view can lag.
            logger.exception("Could not add job %s's events to run %s", job.get("jobId"), job.get("runId"))


class JobNotFound(Exception):
    """No such job for this account and runner."""


class TurnTaken(Exception):
    """Another run of the same chat turn (another model) already has this step's job."""


class JobNotRunning(Exception):
    """The job has already ended, or was never claimed."""

    def __init__(self, status: str):
        super().__init__(f"job is {status}")
        self.status = status


class EventGap(Exception):
    """A batch skipped sequence numbers. The runner resends from expected_seq."""

    def __init__(self, expected_seq: int):
        super().__init__(f"expected event {expected_seq}")
        self.expected_seq = expected_seq


class InvalidTransition(Exception):
    def __init__(self, current: str, target: str):
        super().__init__(f"a {current} job can't become {target}")
        self.current = current
        self.target = target


def can_move(current: str, target: str) -> bool:
    return target in _ALLOWED.get(current, set())


async def setup(pool, notify_run: Optional[Callable[[str, dict], Awaitable[None]]] = None) -> None:
    """Create the tables and remember the pool; called once at startup, after run_events."""
    global _pool, _notify_run
    _pool = pool
    _notify_run = notify_run or _dbos_send
    async with pool.connection() as conn:
        for statement in _CREATE_STATEMENTS:
            await conn.execute(statement)
    logger.info("coding job tables ready")


async def _dbos_send(run_id: str, message: dict) -> None:
    from dbos import DBOS

    await DBOS.send_async(run_id, message, topic="resume")


def runner_view(row: dict) -> dict:
    return {
        "runnerId": row["runner_id"],
        "deviceName": row.get("device_name"),
        "appVersion": row.get("app_version"),
        "adapters": row.get("adapters") or [],
        "lastHeartbeat": _iso(row.get("last_heartbeat")),
    }


def job_view(row: dict) -> dict:
    """A job as the runner sees it. The proxy passes this object through unchanged."""
    return {
        "jobId": row["job_id"],
        "runId": row["run_id"],
        "nodeId": row["node_id"],
        "status": row["status"],
        "settings": row.get("settings") or {},
        "prompt": row.get("prompt") or "",
        "preferences": row.get("preferences"),
        "lastSeq": int(row.get("last_seq") or 0),
        "createdAt": _iso(row.get("created_at")),
        "startedAt": _iso(row.get("started_at")),
        "endedAt": _iso(row.get("ended_at")),
        "errorCode": row.get("error_code"),
    }


def _iso(value) -> Optional[str]:
    return value.isoformat() if value is not None and hasattr(value, "isoformat") else value


async def register_runner(customer_id: str, runner_id: str, device_name: Optional[str],
                          app_version: Optional[str], adapters: list) -> dict:
    async with _pool.connection() as conn:
        cur = await conn.execute(
            f"""
            INSERT INTO {RUNNERS_TABLE} (customer_id, runner_id, device_name, app_version, adapters)
            VALUES (%s, %s, %s, %s, %s)
            ON CONFLICT (customer_id, runner_id) DO UPDATE SET
                device_name = EXCLUDED.device_name,
                app_version = EXCLUDED.app_version,
                adapters = EXCLUDED.adapters,
                last_heartbeat = now()
            RETURNING *
            """,
            (customer_id, runner_id, device_name, app_version, Json(adapters or [])),
        )
        return runner_view(await cur.fetchone())


async def heartbeat(customer_id: str, runner_id: str, adapters: Optional[list] = None,
                    holding=_NOT_SENT) -> Optional[dict]:
    """Marks the runner online. Returns None for a runner that never registered, else
    the jobs it should stop: its jobs that were stopped or failed while it ran them.

    `holding` is the job the runner has (None for none), when the runner says. A job it was
    handed over LOST_HANDOFF_SEC ago that it doesn't have and that sent no event never reached
    it, so it is queued again for the runner's next poll."""
    async with _pool.connection() as conn:
        if adapters is None:
            cur = await conn.execute(
                f"UPDATE {RUNNERS_TABLE} SET last_heartbeat = now() WHERE customer_id = %s AND runner_id = %s RETURNING runner_id",
                (customer_id, runner_id),
            )
        else:
            cur = await conn.execute(
                f"UPDATE {RUNNERS_TABLE} SET last_heartbeat = now(), adapters = %s"
                " WHERE customer_id = %s AND runner_id = %s RETURNING runner_id",
                (Json(adapters), customer_id, runner_id),
            )
        if await cur.fetchone() is None:
            return None
        if holding is not _NOT_SENT:
            cur = await conn.execute(
                f"""
                UPDATE {JOBS_TABLE} SET status = %s, started_at = NULL
                WHERE customer_id = %s AND runner_id = %s AND status = %s AND last_seq = 0
                  AND started_at < now() - make_interval(secs => %s) AND job_id IS DISTINCT FROM %s
                RETURNING job_id
                """,
                (QUEUED, customer_id, runner_id, RUNNING, LOST_HANDOFF_SEC, holding),
            )
            for row in await cur.fetchall():
                logger.info("Runner %s never got job %s: queued it again", runner_id, row["job_id"])
        cur = await conn.execute(
            f"""
            SELECT job_id FROM {JOBS_TABLE}
            WHERE customer_id = %s AND runner_id = %s AND status IN (%s, %s)
              AND started_at IS NOT NULL AND ended_at > now() - make_interval(secs => %s)
            ORDER BY ended_at
            """,
            (customer_id, runner_id, STOPPED, FAILED, _STOP_NOTICE_SEC),
        )
        return {"stopJobIds": [row["job_id"] for row in await cur.fetchall()]}


async def is_registered(customer_id: str, runner_id: str) -> bool:
    """True when this account registered the runner. Runner ids are per account, so another
    account's runner is not registered here."""
    async with _pool.connection() as conn:
        cur = await conn.execute(
            f"SELECT 1 AS found FROM {RUNNERS_TABLE} WHERE customer_id = %s AND runner_id = %s",
            (customer_id, runner_id),
        )
        return await cur.fetchone() is not None


async def is_online(customer_id: str, runner_id: Optional[str]) -> bool:
    if not runner_id:
        return False
    async with _pool.connection() as conn:
        cur = await conn.execute(
            f"""
            SELECT 1 AS online FROM {RUNNERS_TABLE}
            WHERE customer_id = %s AND runner_id = %s
              AND last_heartbeat > now() - make_interval(secs => %s)
            """,
            (customer_id, runner_id, OFFLINE_AFTER_SEC),
        )
        return await cur.fetchone() is not None


async def create_job(customer_id: str, run_id: str, node_id: str, runner_id: str, settings: dict,
                     prompt: str, preferences: Optional[dict] = None, job_id: Optional[str] = None,
                     turn_key: Optional[str] = None) -> dict:
    """A queued job for the run's runner. A durable run replays its node after a crash, so
    the node passes a job_id derived from the run and step: creating it twice is harmless.
    `turn_key` names the chat turn, step and pass; when another run (another model) already holds
    it, nothing is created and TurnTaken is raised."""
    job_id = job_id or f"job_{uuid.uuid4().hex}"
    async with _pool.connection() as conn:
        cur = await conn.execute(
            f"""
            INSERT INTO {JOBS_TABLE} (job_id, customer_id, run_id, node_id, runner_id, status, settings, prompt, preferences, turn_key)
            VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s, %s)
            ON CONFLICT DO NOTHING
            """,
            (job_id, customer_id, run_id, node_id, runner_id, QUEUED, Json(settings or {}), prompt, Json(preferences), turn_key),
        )
        cur = await conn.execute(f"SELECT * FROM {JOBS_TABLE} WHERE job_id = %s", (job_id,))
        row = await cur.fetchone()
    if row is None:
        raise TurnTaken(turn_key or "")
    return job_view(row)


async def claim_next_job(customer_id: str, runner_id: str) -> Optional[dict]:
    """The runner's oldest queued job, now running; None when there is none."""
    async with _pool.connection() as conn:
        cur = await conn.execute(
            f"""
            UPDATE {JOBS_TABLE} SET status = %s, started_at = now()
            WHERE job_id = (
                SELECT job_id FROM {JOBS_TABLE}
                WHERE customer_id = %s AND runner_id = %s AND status = %s
                ORDER BY created_at
                LIMIT 1
                FOR UPDATE SKIP LOCKED
            )
            RETURNING *
            """,
            (RUNNING, customer_id, runner_id, QUEUED),
        )
        row = await cur.fetchone()
        return job_view(row) if row else None


async def wait_for_job(customer_id: str, runner_id: str, wait_sec: float,
                       poll_sec: float = _CLAIM_POLL_SEC) -> Optional[dict]:
    """Long poll: claims a job as soon as one is queued, or gives up after wait_sec."""
    loop = asyncio.get_running_loop()
    deadline = loop.time() + max(0.0, wait_sec)
    while True:
        job = await claim_next_job(customer_id, runner_id)
        if job is not None:
            return job
        remaining = deadline - loop.time()
        if remaining <= 0:
            return None
        await asyncio.sleep(min(poll_sec, remaining))


async def get_job(customer_id: str, job_id: str, runner_id: Optional[str] = None) -> Optional[dict]:
    async with _pool.connection() as conn:
        if runner_id is None:
            cur = await conn.execute(
                f"SELECT * FROM {JOBS_TABLE} WHERE job_id = %s AND customer_id = %s", (job_id, customer_id))
        else:
            cur = await conn.execute(
                f"SELECT * FROM {JOBS_TABLE} WHERE job_id = %s AND customer_id = %s AND runner_id = %s",
                (job_id, customer_id, runner_id),
            )
        row = await cur.fetchone()
        return row


async def allow_servers(customer_id: str, runner_id: str, job_id: str, servers: list[dict]) -> dict:
    """The MCP servers the person ticked in the Mac app's run dialog, for this run: only for a
    running job that had nothing saved (the dialog asked). The proxy has checked each server is
    the account's. Returns the job as the runner sees it."""
    async with _pool.connection() as conn:
        cur = await conn.execute(
            f"""
            UPDATE {JOBS_TABLE}
            SET preferences = jsonb_set(COALESCE(preferences, '{{}}'::jsonb), '{{mcpServers}}', %s::jsonb)
            WHERE job_id = %s AND customer_id = %s AND runner_id = %s AND status = %s
              AND COALESCE(preferences->>'source', 'none') = 'none'
            RETURNING *
            """,
            (Json(servers), job_id, customer_id, runner_id, RUNNING),
        )
        row = await cur.fetchone()
        if row is not None:
            return job_view(row)
        current = await get_job(customer_id, job_id, runner_id)
        if current is None:
            raise JobNotFound(job_id)
        if current["status"] != RUNNING:
            raise JobNotRunning(current["status"])
        raise ServersAlreadySaved()


class ServersAlreadySaved(Exception):
    """The job's servers came from a saved preference; the run dialog didn't choose them."""


def capped_preference(preference: Optional[dict], max_level: Optional[str]) -> dict:
    """The level a job carries: the run's coding preference (resolved by the proxy from the
    chat, its project, or the agent of a Try it run), capped by the step's maximum. A capped
    level says it came from the step. With no level the Mac app asks, offering no more than
    the maximum. The ids say where the Mac app saves its answer. mcpServers are the servers the
    coding agent may use, as the proxy resolved them."""
    preference = preference or {}
    level = preference.get("level") if preference.get("level") in LEVELS else None
    source = preference.get("source") if level else "none"
    if level and max_level in LEVELS and LEVELS.index(level) > LEVELS.index(max_level):
        level, source = max_level, "step"
    return {
        "level": level,
        "source": source,
        "conversationId": preference.get("conversationId"),
        "projectId": preference.get("projectId"),
        "agentId": preference.get("agentId"),
        "mcpServers": [server for server in preference.get("mcpServers") or [] if isinstance(server, dict)],
    }


def new_events(last_seq: int, events: list[dict]) -> list[dict]:
    """The events of a batch not yet accepted, in order. Raises EventGap when the batch
    starts past the next expected number or skips one: the runner resends from there."""
    fresh = sorted((e for e in events if int(e["seq"]) > last_seq), key=lambda e: int(e["seq"]))
    expected = last_seq + 1
    for event in fresh:
        if int(event["seq"]) != expected:
            raise EventGap(expected)
        expected += 1
    return fresh


async def accept_events(customer_id: str, runner_id: str, job_id: str, events: list[dict]) -> tuple[dict, list[dict]]:
    """Records a batch. Returns the job (with its new last_seq) and the events it had not
    seen, for the caller to add to the run. A resent batch returns no new events."""
    row = await get_job(customer_id, job_id, runner_id)
    if row is None:
        raise JobNotFound(job_id)
    if row["status"] != RUNNING:
        raise JobNotRunning(row["status"])
    fresh = new_events(int(row["last_seq"]), events)
    if not fresh:
        return job_view(row), []
    new_last = int(fresh[-1]["seq"])
    async with _pool.connection() as conn:
        cur = await conn.execute(
            f"""
            UPDATE {JOBS_TABLE} SET last_seq = %s
            WHERE job_id = %s AND customer_id = %s AND runner_id = %s AND last_seq = %s AND status = %s
            RETURNING *
            """,
            (new_last, job_id, customer_id, runner_id, int(row["last_seq"]), RUNNING),
        )
        updated = await cur.fetchone()
    if updated is None:
        # Another request moved the job on first: answer from its state now.
        current = await get_job(customer_id, job_id, runner_id)
        if current is None:
            raise JobNotFound(job_id)
        if current["status"] != RUNNING:
            raise JobNotRunning(current["status"])
        return await accept_events(customer_id, runner_id, job_id, events)
    return job_view(updated), fresh


def phase_event(phase: str) -> dict:
    """A step.coding event the server makes, not the CLI: `claimed` when the Mac took the job,
    `started` when the person approved the run. Their seq keeps them before the runner's events."""
    return {"type": "phase", "phase": phase, "seq": -1 if phase == "claimed" else 0}


def question_view(row: dict) -> dict:
    return {"questionId": row["question_id"], "requestId": row["request_id"], "status": row["status"],
            "reply": row["reply"], "selections": row["selections"]}


async def _running_job(customer_id: str, runner_id: str, job_id: str) -> dict:
    row = await get_job(customer_id, job_id, runner_id)
    if row is None:
        raise JobNotFound(job_id)
    if row["status"] != RUNNING:
        raise JobNotRunning(row["status"])
    return row


async def ask_question(customer_id: str, runner_id: str, job_id: str, request: dict) -> tuple[dict, dict]:
    """The coding agent asked the person something: keeps the question open on the job and
    returns the job and the question, for the caller to put in front of the person."""
    row = await _running_job(customer_id, runner_id, job_id)
    request = without_nul(request)
    question_id = f"cq_{uuid.uuid4().hex[:24]}"
    async with _pool.connection() as conn:
        cur = await conn.execute(
            f"""
            INSERT INTO {QUESTIONS_TABLE} (question_id, job_id, customer_id, run_id, runner_id, request_id, request, status)
            VALUES (%s, %s, %s, %s, %s, %s, %s, %s)
            RETURNING *
            """,
            (question_id, job_id, customer_id, row["run_id"], runner_id, str(request.get("request_id") or question_id),
             Json(request), QUEUED),
        )
        question = await cur.fetchone()
    return job_view(row), question_view(question)


async def start_job(customer_id: str, runner_id: str, job_id: str) -> dict:
    """The person approved the run on the Mac and the CLI is starting."""
    return job_view(await _running_job(customer_id, runner_id, job_id))


async def answer_question(run_id: str, request_id: Optional[str], reply: str,
                          selections: Optional[list] = None) -> bool:
    """The person's answer, from POST /runs/{id}/resume: goes to the run's open question with
    that request_id, or its newest open one when the answer names none. False when the run has
    no open question, so the answer is for the run itself."""
    async with _pool.connection() as conn:
        cur = await conn.execute(
            f"""
            UPDATE {QUESTIONS_TABLE} SET status = %s, reply = %s, selections = %s, answered_at = now()
            WHERE question_id = (
                SELECT question_id FROM {QUESTIONS_TABLE}
                WHERE run_id = %s AND status = %s AND (%s::text IS NULL OR request_id = %s)
                ORDER BY asked_at DESC
                LIMIT 1
                FOR UPDATE SKIP LOCKED
            )
            RETURNING question_id
            """,
            (ANSWERED, without_nul(reply), Json(without_nul(selections)) if selections is not None else None,
             run_id, QUEUED, request_id, request_id),
        )
        return await cur.fetchone() is not None


async def get_question(customer_id: str, runner_id: str, job_id: str, question_id: str) -> Optional[dict]:
    async with _pool.connection() as conn:
        cur = await conn.execute(
            f"SELECT * FROM {QUESTIONS_TABLE} WHERE question_id = %s AND job_id = %s AND customer_id = %s AND runner_id = %s",
            (question_id, job_id, customer_id, runner_id),
        )
        row = await cur.fetchone()
        return question_view(row) if row else None


async def wait_for_answer(customer_id: str, runner_id: str, job_id: str, question_id: str, wait_sec: float,
                          poll_sec: float = _ANSWER_POLL_SEC) -> Optional[dict]:
    """Long poll: the question as soon as it is answered or withdrawn, else as it stands after
    wait_sec (still queued); None when there is no such question for this runner's job."""
    loop = asyncio.get_running_loop()
    deadline = loop.time() + max(0.0, wait_sec)
    while True:
        question = await get_question(customer_id, runner_id, job_id, question_id)
        if question is None or question["status"] != QUEUED:
            return question
        remaining = deadline - loop.time()
        if remaining <= 0:
            return question
        await asyncio.sleep(min(poll_sec, remaining))


async def _withdraw_questions(where: str, params: tuple) -> int:
    async with _pool.connection() as conn:
        cur = await conn.execute(
            f"UPDATE {QUESTIONS_TABLE} SET status = %s, answered_at = now() WHERE status = %s AND {where}",
            (WITHDRAWN, QUEUED, *params),
        )
        return cur.rowcount


def without_nul(value):
    """The value with every NUL character in its text replaced by U+FFFD. Postgres can't store
    NUL in text or jsonb, and a CLI's output (a binary file, a command's bytes) may carry one."""
    if isinstance(value, str):
        return value.replace("\x00", "\ufffd")
    if isinstance(value, dict):
        return {without_nul(k): without_nul(v) for k, v in value.items()}
    if isinstance(value, list):
        return [without_nul(v) for v in value]
    return value


async def _end(customer_id: str, job_id: str, target: str, runner_id: Optional[str],
               result: Optional[dict] = None, code: Optional[str] = None,
               params: Optional[dict] = None) -> dict:
    row = await get_job(customer_id, job_id, runner_id)
    if row is None:
        raise JobNotFound(job_id)
    if not can_move(row["status"], target):
        raise InvalidTransition(row["status"], target)
    async with _pool.connection() as conn:
        cur = await conn.execute(
            f"""
            UPDATE {JOBS_TABLE}
            SET status = %s, result = %s, error_code = %s, error_params = %s, ended_at = now()
            WHERE job_id = %s AND customer_id = %s AND status = %s
            RETURNING *
            """,
            (target, Json(result), code, Json(params), job_id, customer_id, row["status"]),
        )
        updated = await cur.fetchone()
    if updated is None:
        current = await get_job(customer_id, job_id)
        raise InvalidTransition(current["status"] if current else "missing", target)
    await _withdraw_questions("job_id = %s", (job_id,))
    return updated


async def finish_job(customer_id: str, runner_id: str, job_id: str, result: dict) -> dict:
    """The CLI finished: keep the result and resume the run with it."""
    result = without_nul(result)
    row = await _end(customer_id, job_id, FINISHED, runner_id, result=result)
    await _notify(row, {"coding_job": job_id, "status": FINISHED, "result": result})
    return job_view(row)


async def fail_job(customer_id: str, job_id: str, code: str, params: Optional[dict] = None,
                   runner_id: Optional[str] = None) -> dict:
    """The job could not run or broke off: resume the run with the failure."""
    params = without_nul(params)
    row = await _end(customer_id, job_id, FAILED, runner_id, code=code, params=params)
    await _notify(row, {"coding_job": job_id, "status": FAILED, "code": code, "params": params or {}})
    return job_view(row)


async def stop_job(customer_id: str, job_id: str) -> Optional[dict]:
    """The run stopped waiting (time limit, Stop): the runner learns from its next heartbeat.
    Nothing is sent to the run, which is the one stopping. Ended jobs stay as they are."""
    try:
        return job_view(await _end(customer_id, job_id, STOPPED, None))
    except (JobNotFound, InvalidTransition):
        return None


async def stop_run_jobs(run_id: str) -> list[str]:
    """The run was stopped: its jobs not yet ended stop, and each runner learns from its
    next heartbeat. Returns the stopped jobs' ids."""
    async with _pool.connection() as conn:
        cur = await conn.execute(
            f"""
            UPDATE {JOBS_TABLE} SET status = %s, ended_at = now()
            WHERE run_id = %s AND status IN (%s, %s)
            RETURNING job_id
            """,
            (STOPPED, run_id, QUEUED, RUNNING),
        )
        stopped = [row["job_id"] for row in await cur.fetchall()]
    if stopped:
        await _withdraw_questions("run_id = %s", (run_id,))
    return stopped


async def delete_conversation_jobs(conversation_ids: list[str]) -> int:
    """Deletes the jobs of these chats, whoever ran them: the owner's, and those of anyone the
    chat was shared with to edit, which are under that person's account. A job names its chat
    in its preferences (the run's coding preference), and the proxy starts a chat's run only for
    someone who may edit the chat. Returns how many."""
    ids = [conversation_id for conversation_id in conversation_ids if conversation_id]
    if not ids:
        return 0
    return await _delete_jobs("preferences->>'conversationId' = ANY(%s)", (ids,))


async def delete_run_jobs(customer_id: str, run_ids: list[str]) -> int:
    """Deletes the account's jobs of these runs (a test run's). Returns how many."""
    ids = [run_id for run_id in run_ids if run_id]
    if not ids:
        return 0
    return await _delete_jobs("customer_id = %s AND run_id = ANY(%s)", (customer_id, ids))


async def delete_customer(customer_id: str) -> dict:
    """Deletes every job the account ran, in its own chats and in chats others shared with it,
    and its runners: each Mac's name, app version and coding agents."""
    jobs = await _delete_jobs("customer_id = %s", (customer_id,))
    async with _pool.connection() as conn:
        cur = await conn.execute(f"DELETE FROM {RUNNERS_TABLE} WHERE customer_id = %s", (customer_id,))
        runners = cur.rowcount
    return {"jobs": jobs, "runners": runners}


async def _delete_jobs(where: str, params: tuple) -> int:
    """Deletes the jobs that match. A run still waiting on one of them is told it stopped, so it
    goes on now rather than at its time limit; the runner learns from the 404 on its next call."""
    async with _pool.connection() as conn:
        cur = await conn.execute(f"DELETE FROM {JOBS_TABLE} WHERE {where} RETURNING job_id, run_id, status", params)
        rows = await cur.fetchall()
    if rows:
        async with _pool.connection() as conn:
            await conn.execute(f"DELETE FROM {QUESTIONS_TABLE} WHERE job_id = ANY(%s)", ([row["job_id"] for row in rows],))
    for row in rows:
        if row["status"] not in ENDED:
            await _notify(row, {"coding_job": row["job_id"], "status": STOPPED, "code": STOPPED_CODE})
    return len(rows)


async def _notify(row: dict, message: dict) -> None:
    try:
        await _notify_run(row["run_id"], message)
    except Exception:
        # The run may already be gone (cancelled, swept); the job's state is what counts.
        logger.exception("Could not tell run %s about job %s", row["run_id"], row["job_id"])


async def sweep_disconnected() -> int:
    """Fails the queued and running jobs whose runner went offline. Returns how many."""
    async with _pool.connection() as conn:
        cur = await conn.execute(
            f"""
            SELECT j.customer_id, j.job_id FROM {JOBS_TABLE} j
            LEFT JOIN {RUNNERS_TABLE} r ON r.customer_id = j.customer_id AND r.runner_id = j.runner_id
            WHERE j.status IN (%s, %s)
              AND j.created_at < now() - make_interval(secs => %s)
              AND (r.last_heartbeat IS NULL OR r.last_heartbeat < now() - make_interval(secs => %s))
            """,
            (QUEUED, RUNNING, OFFLINE_AFTER_SEC, OFFLINE_AFTER_SEC),
        )
        rows = await cur.fetchall()
    failed = 0
    for row in rows:
        try:
            await fail_job(row["customer_id"], row["job_id"], DISCONNECTED_CODE)
            failed += 1
        except (JobNotFound, InvalidTransition):
            continue
    if failed:
        logger.info("Failed %d coding job(s) whose Mac app disconnected", failed)
    return failed


async def sweep_loop() -> None:
    while True:
        try:
            await sweep_disconnected()
        except asyncio.CancelledError:
            break
        except Exception:
            logger.exception("Coding job sweep failed")
        try:
            await asyncio.sleep(SWEEP_INTERVAL_SEC)
        except asyncio.CancelledError:
            break
