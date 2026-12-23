"""Errors as they may be written down.

A vendor SDK's exception carries the HTTP request it sent (the API key in
its headers) and the response; its text can quote the key too. Two sinks
take errors here: DBOS, which pickles a failed step's or workflow's exception
into Postgres, and the run's own records (events, checkpointed state, the
activity log), which keep error strings. Both go through this module, so
what is stored is the error's class name and its redacted message, nothing
else (DURABLE_AGENTS_DBOS_PLAN §5.5, UA-502, UA-504).
"""
from __future__ import annotations

from dbos._error import DBOSBaseException, DBOSMaxStepRetriesExceeded
from dbos._serialization import DefaultSerializer

from encoding_library.observability import redact


class PersistedError(Exception):
    """What a foreign exception becomes before it is pickled: its class name
    and redacted message, and nothing of its attributes. It unpickles on any
    machine, the SDK installed or not, which a replayed step needs (UA-496)."""

    def __init__(self, type_name: str, message: str):
        super().__init__(f"{type_name}: {message}" if message else type_name)
        self.type_name = type_name
        self.message = message

    def __reduce__(self):
        return (PersistedError, (self.type_name, self.message))


def error_text(e: BaseException) -> str:
    """`Type: message` with any key-shaped token redacted: the form a step's
    error takes in the run's events, state and activity log."""
    message = str(e)
    return (redact(f"{type(e).__name__}: {message}") if message else None) or type(e).__name__


def persistable(e: BaseException) -> BaseException:
    """`e` as DBOS may store it. DBOS's own exceptions are plain data and keep
    their class (DBOS reads them back on recovery); their `errors` list, when
    they have one, is converted. Anything else becomes a PersistedError."""
    if isinstance(e, DBOSMaxStepRetriesExceeded):
        return DBOSMaxStepRetriesExceeded(e.step_name, e.max_retries, [persistable(inner) for inner in e.errors])
    if isinstance(e, (DBOSBaseException, PersistedError)):
        return e
    return PersistedError(type(e).__name__, redact(str(e)) or "")


class ScrubbingSerializer(DefaultSerializer):
    """DBOS's default pickle serializer, with every exception reduced by
    persistable() first. Inputs, outputs and other values are untouched: they
    carry no secret by construction (credentials never enter a workflow input
    or a step result), and a run's text must replay exactly as it was."""

    def serialize(self, data) -> str:
        if isinstance(data, BaseException):
            data = persistable(data)
        return super().serialize(data)

    def name(self) -> str:
        # Its own name: DBOS routes a row labelled "py_pickle" to its built-in
        # serializer, so a subclass under that name would never be called.
        # Rows written before this one carry "py_pickle" and still read.
        return "py_pickle_scrubbed"
