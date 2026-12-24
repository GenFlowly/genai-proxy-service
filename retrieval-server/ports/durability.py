"""Durability: the binding modules a host puts on sys.path by name.

The engine imports these by name, so the cloud keeps its module names (and
everything DBOS and LangGraph wrote under them). Each host provides all of
them: hosts/cloud/ (Postgres) and hosts/mac/bind/ (SQLite, one file).
"""
import importlib

# The format of a durable run's recorded steps and checkpoints. An engine
# adopts a parked or interrupted run of an earlier engine version when this
# is the same; bump it with a change to runs.py or the graph runtime that
# makes earlier runs unrecoverable.
RUNS_FORMAT = 1

MODULES = {
    "durable_runtime": (
        "config_present", "dbos_constructed", "is_ready", "get_checkpointer", "startup", "shutdown",
        "RUN_RETENTION_SEC",
    ),
    "run_events": (
        "publish", "read_since", "elapsed_ms", "awaiting_input", "latest_seq", "delete_run",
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
