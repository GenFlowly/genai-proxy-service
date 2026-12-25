"""The partition (account id) the engine is working for, in this context.

A durable run sets it from its own input at the top of its body, so a run
started, recovered or resumed always carries its own account, whatever
account the app shows now. Asyncio tasks and worker threads started inside
inherit it. A host that calls out on an account's behalf (the Mac's gateway,
MCP host and coding runner) reads it here.
"""
import contextlib
import contextvars
from typing import Optional

_current: contextvars.ContextVar[Optional[str]] = contextvars.ContextVar("engine_partition", default=None)


def current() -> Optional[str]:
    return _current.get()


def set(account_id: Optional[str]):
    return _current.set(account_id)


@contextlib.contextmanager
def use(account_id: Optional[str]):
    token = _current.set(account_id)
    try:
        yield
    finally:
        _current.reset(token)
