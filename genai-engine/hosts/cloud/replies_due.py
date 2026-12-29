"""Takes up the replies that no process is saving.

A run outlives the engine that started it: DBOS brings it to its end after a restart. What saves its
reply is a task of the process that started it (turn_semantics.turn.finalize), which is gone by then.
The run's row says that its reply is still due, and which machine saves it. So every machine looks
at the rows of the turns' runs, at its start and then every INTERVAL_SEC, for those that are due and
that it isn't following:

  * its own: it follows them again. Fly keeps a machine's id over deploys and restarts, and never runs
    two processes under one;
  * another machine's whose run ended OTHERS_AFTER_SEC ago: that machine is away, and one of the others
    saves the reply;
  * a run that nobody will bring to its end, since its machine is gone for good, or is on a version that
    DBOS doesn't recover it on: it is counted and logged, and its reply is lost;
  * a run that has ended and whose reply nobody can save any more, since whoever took it up is gone, or its
    row doesn't tell of it: it is counted and logged too.

A run that never ran (runs.NEVER_RAN) has no reply. Its own machine takes it out of its chat's pending runs, for the
process that gave its start up may have ended before that.

Of all who take up a reply one does: before OTHERS_AFTER_SEC / 2 only its own machine may, and after
that it takes an id that is given once (runs.take). A reply saved here is saved as any other: with the
time its run ended, never over a newer one, and never in a deleted conversation. One that was saved
already, by a process that didn't get to note it, is only noted.

No reply stays due once its run has ended, so the cleanup (run_cleanup) keeps the row and the events of
one that is.
"""
import asyncio
import logging
import time
from typing import Optional

from encoding_library.observability import count, gauge

import durable_runtime
from routes.turns import ENGINE_RUN_PREFIX, KEEPER, store

logger = logging.getLogger(__name__)

INTERVAL_SEC = durable_runtime.RUN_CLEANUP_INTERVAL_SEC
# Longer than a machine tries to save a reply and takes to come back from a deploy.
OTHERS_AFTER_SEC = 600.0
_BATCH = 500
_TAKEN, _LEFT = "taken", "left"
_left_behind = 0


async def _due() -> list:
    """The rows of the turns' runs whose reply is still due, and of those that never ran."""
    import runs
    from dbos import DBOS

    from turn_semantics.turn import REPLY_DUE

    due, offset = [], 0
    while True:
        rows = await DBOS.list_workflows_async(name="agent_run", workflow_id_prefix=ENGINE_RUN_PREFIX, limit=_BATCH,
                                               offset=offset, load_input=False, load_output=False)
        due += [row for row in rows if (row.attributes or {}).get("reply") in (REPLY_DUE, runs.NEVER_RAN)]
        if len(rows) < _BATCH:
            return due
        offset += _BATCH


async def take_up() -> int:
    """One look at the replies that are due; how many it took up."""
    global _left_behind
    taken, left = 0, []
    for row in await _due():
        try:
            found = await _look_at(row)
        except Exception:
            # It stays due for the next look, and holds none of the others up.
            logger.warning("Run %s: its reply is due and can't be taken up now", row.workflow_id, exc_info=True)
            continue
        taken += found == _TAKEN
        if found == _LEFT:
            left.append(row.workflow_id)
    if len(left) > _left_behind:
        logger.warning("Runs that nobody brings to their end, with their replies: %s", ", ".join(left))
    _left_behind = len(left)
    return taken


async def _look_at(row) -> Optional[str]:
    """What this machine does about one reply that is due: _TAKEN, or _LEFT when its run comes to no end."""
    import runs
    from dbos import DBOS

    from turn_semantics import cost
    from turn_semantics import turn as turns

    run_id, now = row.workflow_id, time.time()
    if run_id in turns._finalizers or runs.given_up(run_id):
        return None
    mine = row.attributes.get("keeper") == KEEPER
    if row.attributes["reply"] == runs.NEVER_RAN:
        turn = turns.Turn.of_record(run_id, row.attributes) if mine else None
        return await turns.let_go(store(), turn) if turn else None
    since = now - row.completed_at / 1000 if row.completed_at else None
    if since is None and not (mine and row.app_version == DBOS.application_version):
        silent = mine or await durable_runtime.is_left(row)
        return _LEFT if silent else None
    if since is not None and not mine and since < OTHERS_AFTER_SEC:
        return None
    turn = turns.Turn.of_record(run_id, row.attributes)
    if turn is None:
        return await turns.give_up(store(), run_id, None)
    if since is not None:
        if await turns.already_saved(store(), turn, await durable_runtime.last_heard(row)):
            return None
        name = f"{run_id}_reply"
        if since >= OTHERS_AFTER_SEC / 2 and not await runs.take(name):
            # Who took it saves it, or died: saving takes less than this.
            return await turns.give_up(store(), run_id, turn) if now - await runs.taken_at(name) >= OTHERS_AFTER_SEC else None
    turns.finalize_in_background(store(), turn, cost.overlaid(store().catalog_rates))
    count("turn_reply_taken_up_total", source="own" if mine else "other")
    logger.info("Run %s: its reply is saved from here on", run_id)
    return _TAKEN


async def loop() -> None:
    gauge("turn_runs_left_behind", lambda: float(_left_behind))
    while True:
        try:
            if durable_runtime.is_ready():
                await take_up()
        except Exception:
            logger.exception("The replies that are due could not be taken up")
        await asyncio.sleep(INTERVAL_SEC if durable_runtime.is_ready() else durable_runtime.START_AGAIN_SEC)
