"""run_events on the SQLite file: each run's ordered event channel.

Same functions and behaviour as the cloud's run_events.py (Postgres), so the
engine's runs.py and the stream routes use either one. A row carries the run's
partition (account_id), taken from the runs table.
"""
import asyncio
import json
import logging
import sqlite3

from hosts.mac.threads import to_end

logger = logging.getLogger(__name__)

_PUBLISH_ATTEMPTS = 3
_conn = None
_lock: asyncio.Lock | None = None


async def setup(conn) -> None:
    """Remember the aiosqlite connection (autocommit) the channel writes through."""
    global _conn, _lock
    _conn = conn
    _lock = asyncio.Lock()


async def _fetchall(sql: str, params: tuple) -> list:
    """The statement and its rows in one call to the connection's thread: until its last row is read, an INSERT that
    returns rows keeps the file locked, and between two calls that is for as long as the event loop is held up."""
    async def call():
        async with _lock:
            return list(await _conn.execute_fetchall(sql, params))

    return await to_end(call())


async def _fetchone(sql: str, params: tuple):
    rows = await _fetchall(sql, params)
    return rows[0] if rows else None


async def publish(run_id: str, event: dict, terminal: bool = False) -> int:
    return await append(run_id, [json.dumps(event)], terminal)


async def append(run_id: str, events: list[str], terminal: bool = False) -> int:
    attempts = 0
    while True:
        try:
            rows = await _fetchall(
                "INSERT INTO run_events (run_id, seq, event, terminal, account_id)"
                " SELECT ?, newest.seq + new.key + 1, new.value, ? AND new.key = ?,"
                " COALESCE((SELECT account_id FROM runs WHERE run_id = ?), 'local')"
                " FROM (SELECT COALESCE(MAX(seq), 0) AS seq FROM run_events WHERE run_id = ?) AS newest, json_each(?) AS new"
                " RETURNING seq",
                (run_id, int(terminal), len(events) - 1, run_id, run_id, json.dumps(events)),
            )
            from hosts.mac import awake

            awake.note_event(run_id, json.loads(events[-1]), terminal)
            return max(row[0] for row in rows)
        except sqlite3.IntegrityError:
            attempts += 1
            if attempts >= _PUBLISH_ATTEMPTS:
                raise


async def read_since(run_id: str, from_seq: int = 0, limit: int = 500) -> list[dict]:
    rows = await _fetchall(
        "SELECT seq, event, terminal, created_at FROM run_events WHERE run_id = ? AND seq > ? ORDER BY seq LIMIT ?",
        (run_id, from_seq, limit),
    )
    return [{"seq": r[0], "event": json.loads(r[1]), "terminal": bool(r[2]), "at": r[3] / 1000} for r in rows]


async def elapsed_ms(run_id: str) -> int | None:
    row = await _fetchone(
        "SELECT seq, json_extract(event, '$.activity.at'),"
        " CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER) - created_at"
        " FROM run_events WHERE run_id = ? AND json_type(event, '$.activity') IS NOT NULL"
        " AND json_type(event, '$.activity.at') IN ('integer', 'real')"
        " ORDER BY seq DESC LIMIT 1",
        (run_id,),
    )
    if row is None:
        return None
    paused = await _fetchone(
        "SELECT EXISTS (SELECT 1 FROM run_events WHERE run_id = ? AND seq > ?"
        " AND json_type(event, '$.awaiting_input') IS NOT NULL)",
        (run_id, row[0]),
    )
    return int(row[1]) + (0 if paused[0] else max(0, int(row[2])))


async def awaiting_input(run_id: str) -> bool:
    row = await _fetchone(
        "SELECT json_type(event, '$.awaiting_input') IS NOT NULL FROM run_events"
        " WHERE run_id = ? ORDER BY seq DESC LIMIT 1",
        (run_id,),
    )
    return bool(row and row[0])


async def latest_seq(run_id: str) -> int:
    row = await _fetchone("SELECT COALESCE(MAX(seq), 0) FROM run_events WHERE run_id = ?", (run_id,))
    return row[0]


async def delete_run(run_id: str) -> None:
    await _fetchall("DELETE FROM run_events WHERE run_id = ?", (run_id,))
