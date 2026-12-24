"""Tells Electron while a run is working, so the Mac doesn't idle-sleep in
the middle of a turn: POST /host/run-active {"active": true} when the first
run of the process becomes active, {"active": false} when the last one stops,
signed for the partition of the run that changed the count.

A run is active from its first event until its terminal event, its cancel,
or the end of its reply's finalizer. A run parked on the person (its newest
event asks for input) is not active; its next event makes it active again.
Best effort: a failed call is logged, never raised into a run.
"""
import asyncio
import logging

logger = logging.getLogger(__name__)

_active: dict[str, str] = {}
_lock: asyncio.Lock | None = None
_tasks: set[asyncio.Task] = set()


def _account_of(run_id: str) -> str | None:
    from ports import partition

    account = partition.current()
    if account:
        return account
    try:
        from hosts.mac import storage

        row = storage.database().conn().execute("SELECT account_id FROM runs WHERE run_id = ?", (run_id,)).fetchone()
        return row[0] if row else None
    except Exception:
        return None


def note_event(run_id: str, event: dict, terminal: bool) -> None:
    """Called for each published run event."""
    if terminal:
        _set(run_id, False)
    else:
        _set(run_id, "awaiting_input" not in (event or {}))


def ended(run_id: str) -> None:
    _set(run_id, False)


def active_runs() -> int:
    return len(_active)


def _set(run_id: str, active: bool) -> None:
    if active == (run_id in _active):
        return
    before = len(_active)
    if active:
        account = _account_of(run_id)
        if not account:
            return
        _active[run_id] = account
    else:
        account = _active.pop(run_id)
    if (before == 0) != (len(_active) == 0):
        try:
            task = asyncio.get_running_loop().create_task(_tell(len(_active) > 0, account))
        except RuntimeError:
            return
        _tasks.add(task)
        task.add_done_callback(_tasks.discard)


async def _tell(active: bool, account: str) -> None:
    global _lock
    if _lock is None:
        _lock = asyncio.Lock()
    async with _lock:
        try:
            from hosts.mac import hostclient

            async with hostclient.host().async_client(timeout=5.0, partition=account) as client:
                response = await client.post("/host/run-active", json={"active": active})
                response.raise_for_status()
        except Exception as e:
            logger.warning("Could not tell the app a run is %s (%s)", "active" if active else "idle",
                           type(e).__name__)


async def drain() -> None:
    """Waits for the calls in flight (tests, shutdown)."""
    while _tasks:
        await asyncio.gather(*list(_tasks), return_exceptions=True)
