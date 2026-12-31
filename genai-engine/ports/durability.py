"""Durability: the binding modules a host puts on sys.path by name.

The engine imports these by name, so the cloud keeps its module names (and
everything DBOS and LangGraph wrote under them). Each host provides all of
them: hosts/cloud/ (Postgres) and hosts/mac/bind/ (SQLite, one file).
"""
import importlib
import logging
import os

# The format of a durable run's recorded steps and checkpoints. An engine
# adopts a parked or interrupted run of an earlier engine version when this
# is the same; bump it with a change to runs.py or the graph runtime that
# makes earlier runs unrecoverable.
RUNS_FORMAT = 1

# How long a run waits for a person's answer, silent, before it gives up.
RESUME_TIMEOUT_SEC = int(os.getenv("RUN_RESUME_TIMEOUT_SEC", "3600"))

# How often a run is run again after an engine broke down under it: a run that brings its engine down
# takes everybody's replies on it along. engine/runs.py counts them for an agent's run.
RECOVERY_ATTEMPTS = int(os.getenv("RUN_RECOVERY_ATTEMPTS", "3"))
# How often DBOS runs a run without events (a title, a helper) again. It counts every restart, a deploy's too.
RESTARTS = 10

# The workflows a new engine takes over from an earlier one.
ADOPTED_WORKFLOWS = ("agent_run", "request_agent_run", "subagent_run", "withdrawn_run")



class EventsNotStored(Exception):
    """run_events could not write a run's events. It names the database's error by class and SQLSTATE: the error itself
    quotes the row, so it is neither the cause nor the context of this one."""

    def __init__(self, kind: str, sqlstate: str | None = None):
        super().__init__(kind, sqlstate)
        self.kind, self.sqlstate = kind, sqlstate

    def __str__(self) -> str:
        return f"the run's events were not stored ({self.kind}, SQLSTATE {self.sqlstate})"


MODULES = {
    "durable_runtime": (
        "config_present", "dbos_constructed", "is_ready", "get_checkpointer", "startup", "shutdown",
        "RUN_RETENTION_SEC",
    ),
    "run_events": (
        "publish", "append", "read_since", "elapsed_ms", "awaiting_input", "latest_seq", "delete_run",
    ),
    "run_cleanup": (
        "delete_checkpoints", "checkpoints_dropped_at_end", "sweep",
    ),
}


def binding(name: str = "durable_runtime"):
    """The host's binding module, or None when no host put one on the path."""
    try:
        return importlib.import_module(name)
    except ModuleNotFoundError as e:
        if e.name != name:
            raise
        return None


def dbos_constructed() -> bool:
    runtime = binding("durable_runtime")
    return bool(runtime is not None and runtime.dbos_constructed())


def adopt_earlier_runs(version: str, executor_ids: list[str], *, adoptable=None,
                       workflow_names=ADOPTED_WORKFLOWS) -> tuple[list[str], list[str]]:
    """Moves the runs an earlier engine left PENDING on these executors onto
    [version] and queues them for recovery, keeping their ids (= the run ids
    the apps reattach and answer by). Returns (adopted, refused): `adoptable`
    is asked of each run's version and id (the Mac adopts only its own runs
    format; the cloud, unset, adopts every release); a refused run is left as
    it was, for the host to end. Call it after DBOS.launch().

    DBOS.launch() recovers only runs of the current version, so without this
    an update strands every run in flight. Recovery replays the run's recorded
    DBOS steps in order; when the new engine reaches a different step at the
    same position, DBOS raises DBOSUnexpectedStepError and the run ends in
    error at once. DBOS 3.4 has no public call for this (its auto-upgrade is an
    enterprise feature), so it writes the same columns DBOS's own recovery
    does; the pinned dbos version pins the schema."""
    import sqlalchemy as sa
    from dbos._dbos import _get_dbos_instance
    from dbos._sys_db import WorkflowStatusString
    from dbos._utils import INTERNAL_QUEUE_NAME

    sys_db = _get_dbos_instance()._sys_db
    ws = sys_db.tables.workflow_status
    pending = (
        ws.c.status == WorkflowStatusString.PENDING.value,
        ws.c.executor_id.in_(executor_ids),
        ws.c.name.in_(list(workflow_names)),
        sa.or_(ws.c.application_version.is_(None), ws.c.application_version != version),
        sys_db._name_filter(ws.c.application_name, sys_db.app_name),
    )
    with sys_db.engine.begin() as c:
        rows = list(c.execute(sa.select(ws.c.workflow_uuid, ws.c.application_version).where(*pending)))
        adopted = [r[0] for r in rows if adoptable is None or adoptable(r[1], r[0])]
        refused = [r[0] for r in rows if r[0] not in set(adopted)]
        if adopted:
            c.execute(
                sa.update(ws)
                .where(ws.c.workflow_uuid.in_(adopted), *pending)
                .values(
                    application_version=version,
                    status=WorkflowStatusString.ENQUEUED.value,
                    owner_xid=None,
                    started_at_epoch_ms=None,
                    updated_at=sys_db._now_ms_sql(),
                    queue_name=sa.func.coalesce(ws.c.queue_name, INTERNAL_QUEUE_NAME),
                )
            )
    if adopted:
        from encoding_library.observability import count

        count("agent_run_adopted_total", len(adopted))
        logging.getLogger(__name__).warning("Adopted %d run(s) an earlier engine left pending", len(adopted))
    return adopted, refused
