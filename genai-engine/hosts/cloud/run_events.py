"""
Poll-based reattach channel for durable runs (see DURABLE_AGENTS_DBOS_PLAN §5.6).

Each durable run appends its outbound stream events to a Postgres table keyed by
(run_id, seq) with a per-run monotonic seq. The SSE endpoint tails the table with
a short poll (SELECT ... WHERE run_id=? AND seq > ? ORDER BY seq); a reconnecting
client passes the last seq it saw and we replay from there, then keep tailing.

Polling — not LISTEN/NOTIFY — because the Supabase session pooler has no working
NOTIFY (P0 spike). The table shares the checkpointer's connection pool, handed in
by durable_runtime.startup().
"""
import asyncio
import functools
import json
import logging
import random

import psycopg
from psycopg.errors import DataError, UniqueViolation

from ports.durability import EventsNotStored
from storable import storable_json

logger = logging.getLogger(__name__)

TABLE = "run_events"
_PUBLISH_ATTEMPTS = 10
# The longest pause before the second try, doubled for each one after it up to _PAUSE_MAX_SEC.
_PAUSE_SEC = 0.01
_PAUSE_MAX_SEC = 0.2
_pool = None
_calls: set[asyncio.Task] = set()

_CREATE_SQL = f"""
CREATE TABLE IF NOT EXISTS {TABLE} (
    run_id     TEXT        NOT NULL,
    seq        BIGINT      NOT NULL,
    event      JSONB       NOT NULL,
    terminal   BOOLEAN     NOT NULL DEFAULT FALSE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (run_id, seq)
);
"""


async def setup(pool) -> None:
    """Create the events table and remember the pool. Called once on startup
    (durable_runtime.startup) before any run can publish."""
    global _pool
    _pool = pool
    async with pool.connection() as conn:
        await conn.execute(_CREATE_SQL)
    logger.info("run_events table ready")


async def _with_connection(call):
    """`call` with a connection of the pool. A caller cancelled before it has one waits no more and takes none. Later
    it leaves at once too, but the call goes on to its end: a connection that is left in the middle of a statement is
    closed, and the pool has few."""
    lent = _pool.connection()
    conn = await lent.__aenter__()

    async def run():
        try:
            result = await call(conn)
        except BaseException as e:
            await lent.__aexit__(type(e), e, e.__traceback__)
            raise
        await lent.__aexit__(None, None, None)
        return result

    task = asyncio.create_task(run())
    _calls.add(task)
    task.add_done_callback(_over)
    return await asyncio.shield(task)


def _over(task: asyncio.Task) -> None:
    _calls.discard(task)
    if not task.cancelled():
        task.exception()  # the caller has it, or left


def _on_connection(call):
    @functools.wraps(call)
    async def lent(*args, **kwargs):
        return await _with_connection(lambda conn: call(conn, *args, **kwargs))

    return lent


async def publish(run_id: str, event: dict, terminal: bool = False) -> int:
    """Append one event to the run's ordered channel; returns its assigned seq.
    `terminal=True` marks the last event so the SSE tailer can close cleanly."""
    return await append(run_id, [json.dumps(event)], terminal)


async def append(run_id: str, events: list[str], terminal: bool = False) -> int:
    """Append events, each as JSON, in one statement: a reader sees all of them or none, in their order. Returns the
    last one's seq; `terminal` is about that one. When Postgres refuses the value of one, those before it are written.
    The agent_run workflow writes a run's events one statement after the other (event_writer), so MAX(seq)+1 is
    computed inline. While a Coding agent step waits, the workflow is quiet and the runner's events come in one batch
    at a time; should two writers still take the same seq, the later one tries again with all of its events. Raises
    EventsNotStored for whatever the database raises."""
    failed = None
    try:
        return await _append(run_id, [storable_json(event) for event in events], terminal)
    except psycopg.Error as e:
        failed = EventsNotStored(type(e).__name__, e.sqlstate)
    raise failed  # outside the handler: the error it stands for quotes the events


async def _append(run_id: str, events: list[str], terminal: bool) -> int:
    longest = _PAUSE_SEC
    for left in reversed(range(_PUBLISH_ATTEMPTS)):
        try:
            return await _insert(run_id, events, terminal)
        except UniqueViolation:
            if not left:
                raise
        except DataError:
            if len(events) == 1:
                raise
            break
        await asyncio.sleep(random.uniform(0, longest))
        longest = min(_PAUSE_MAX_SEC, 2 * longest)
    half = len(events) // 2
    await _append(run_id, events[:half], False)
    return await _append(run_id, events[half:], terminal)


@_on_connection
async def _insert(conn, run_id: str, events: list[str], terminal: bool) -> int:
    cur = await conn.execute(
        f"""
        INSERT INTO {TABLE} (run_id, seq, event, terminal)
        SELECT %(run_id)s, newest.seq + new.n, new.event, %(terminal)s AND new.n = %(count)s
        FROM (SELECT COALESCE(MAX(seq), 0) AS seq FROM {TABLE} WHERE run_id = %(run_id)s) AS newest,
             jsonb_array_elements(%(events)s::jsonb) WITH ORDINALITY AS new(event, n)
        RETURNING seq
        """,
        {"run_id": run_id, "terminal": terminal, "count": len(events), "events": f"[{','.join(events)}]"},
    )
    return max(row["seq"] for row in await cur.fetchall())


@_on_connection
async def read_since(conn, run_id: str, from_seq: int = 0, limit: int = 500) -> list[dict]:
    """Rows with seq > from_seq, oldest first. Each row: {seq, event, terminal, at}, `at` in seconds since 1970.
    The SSE endpoint calls this in a loop, advancing from_seq, so `limit` just
    paginates a fast catch-up — it never drops events."""
    cur = await conn.execute(
        f"""
        SELECT seq, event, terminal, EXTRACT(EPOCH FROM created_at)::float8 AS at FROM {TABLE}
        WHERE run_id = %s AND seq > %s
        ORDER BY seq
        LIMIT %s
        """,
        (run_id, from_seq, limit),
    )
    return await cur.fetchall()


@_on_connection
async def elapsed_ms(conn, run_id: str) -> int | None:
    """How long the run's turn has been going, in the activity log's own time
    (`at`: ms since the turn started, pauses excluded): the newest activity
    event's `at` plus how long ago it was written. A reattaching client starts
    its thinking timer here instead of at its last-seen event. While the run
    waits on a human the clock is stopped, so nothing is added. None before
    the first activity event."""
    cur = await conn.execute(
        f"""
        SELECT seq,
               (event->'activity'->>'at')::bigint AS at,
               (EXTRACT(EPOCH FROM (now() - created_at)) * 1000)::bigint AS age_ms
        FROM {TABLE}
        WHERE run_id = %s AND event ? 'activity'
          AND jsonb_typeof(event->'activity'->'at') = 'number'
        ORDER BY seq DESC
        LIMIT 1
        """,
        (run_id,),
    )
    row = await cur.fetchone()
    if row is None:
        return None
    cur = await conn.execute(
        f"SELECT EXISTS (SELECT 1 FROM {TABLE} WHERE run_id = %s AND seq > %s"
        f" AND event ? 'awaiting_input') AS paused",
        (run_id, row["seq"]),
    )
    paused = (await cur.fetchone())["paused"]
    return int(row["at"]) + (0 if paused else max(0, int(row["age_ms"])))


@_on_connection
async def awaiting_input(conn, run_id: str) -> bool:
    """True while the run is parked on the person: its newest event asks for
    input (a resumed run publishes again before anything else)."""
    cur = await conn.execute(
        f"SELECT event ? 'awaiting_input' AS waiting FROM {TABLE} WHERE run_id = %s ORDER BY seq DESC LIMIT 1",
        (run_id,),
    )
    row = await cur.fetchone()
    return bool(row and row["waiting"])


@_on_connection
async def latest_seq(conn, run_id: str) -> int:
    """Highest seq published for a run (0 if none) — for status/rediscovery."""
    cur = await conn.execute(
        f"SELECT COALESCE(MAX(seq), 0) AS s FROM {TABLE} WHERE run_id = %s",
        (run_id,),
    )
    row = await cur.fetchone()
    return row["s"]


@_on_connection
async def delete_run(conn, run_id: str) -> None:
    """Drop a run's events (cancel)."""
    await conn.execute(f"DELETE FROM {TABLE} WHERE run_id = %s", (run_id,))
