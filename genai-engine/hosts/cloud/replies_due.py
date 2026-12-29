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
    DBOS doesn't recover it on: it is counted and logged, and its reply is lost.

Of all who take up a reply one does: before OTHERS_AFTER_SEC / 2 only its own machine may, and after
that it takes an id that is given once (runs.take). A reply saved here is saved as any other: with the
time its run ended, never over a newer one, and never in a deleted conversation.
"""
import asyncio
import logging
import time

from encoding_library.observability import count, gauge

import durable_runtime
from routes.turns import ENGINE_RUN_PREFIX, KEEPER, store

logger = logging.getLogger(__name__)

INTERVAL_SEC = durable_runtime.RUN_CLEANUP_INTERVAL_SEC
# Longer than a machine tries to save a reply and takes to come back from a deploy.
OTHERS_AFTER_SEC = 600.0
# Longer than a run waits for a person's answer.
LEFT_AFTER_SEC = 2 * 3600.0
_BATCH = 500
_left_behind = 0


async def _due() -> list:
    """The rows of the turns' runs whose reply is still due."""
    from dbos import DBOS

    from turn_semantics.turn import REPLY_DUE

    due, offset = [], 0
    while True:
        rows = await DBOS.list_workflows_async(name="agent_run", workflow_id_prefix=ENGINE_RUN_PREFIX, limit=_BATCH,
                                               offset=offset, load_input=False, load_output=False)
        due += [row for row in rows if (row.attributes or {}).get("reply") == REPLY_DUE]
        if len(rows) < _BATCH:
            return due
        offset += _BATCH


async def take_up() -> int:
    """One look at the replies that are due; how many it took up."""
    global _left_behind
    import runs
    from dbos import DBOS

    from turn_semantics import cost
    from turn_semantics import turn as turns

    taken, left, now = 0, [], time.time()
    for row in await _due():
        run_id = row.workflow_id
        if run_id in turns._finalizers:
            continue
        mine = row.attributes.get("keeper") == KEEPER
        since = now - row.completed_at / 1000 if row.completed_at else None
        if since is None and not (mine and row.app_version == DBOS.application_version):
            if mine or now - row.created_at / 1000 > LEFT_AFTER_SEC:
                left.append(run_id)
            continue
        if since is not None and not mine and since < OTHERS_AFTER_SEC:
            continue
        if since is not None and since >= OTHERS_AFTER_SEC / 2 and not await runs.take(f"{run_id}_reply"):
            continue
        turn = turns.Turn.of_record(run_id, row.attributes)
        if since is not None:
            turn.ended_at = turns.iso(row.completed_at / 1000)
        turns.finalize_in_background(store(), turn, cost.overlaid(store().catalog_rates))
        count("turn_reply_taken_up_total", source="own" if mine else "other")
        logger.info("Run %s: its reply is saved from here on", run_id)
        taken += 1
    if len(left) > _left_behind:
        logger.warning("Runs that nobody brings to their end, with their replies: %s", ", ".join(left))
    _left_behind = len(left)
    return taken


async def loop() -> None:
    gauge("turn_runs_left_behind", lambda: float(_left_behind))
    while True:
        try:
            await take_up()
        except Exception:
            logger.exception("The replies that are due could not be taken up")
        await asyncio.sleep(INTERVAL_SEC)
