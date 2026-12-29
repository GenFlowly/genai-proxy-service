"""A few connections to one Postgres, kept between calls and shared by threads.

Constraints:

* A connection is used by one call at a time, and at most `max_connections`
  are open. A call that finds them all in use waits `wait_seconds` for one,
  then fails (postgres_connections_in_use).
* A connection is only taken back between transactions. One that comes back
  broken, inside a transaction or older than `max_age_seconds` is closed.
* An idle connection says nothing until it is asked, so one with something to
  read was ended by the other side: it is closed, not used. Nothing is sent to
  find that out. A connection lost without a word (a cut network) is found by
  the call that uses it.
* The connection used last is the next one used, so the ones a quiet time does
  not need reach `idle_seconds` and are closed. Time passed is the larger of
  what the monotonic and the wall clock say: a frozen process's monotonic
  clock may have stood still.
* A forked child opens its own connections. It neither uses nor closes its
  parent's: a goodbye sent over the shared socket would end the parent's
  session.
* Nothing is kept in a session, so what is connected to may be a transaction
  pooler.
"""
import os
import select
import threading
import time
import weakref
from contextlib import contextmanager
from typing import Any, Callable, Iterator, Optional

from encoding_library.adapters.text_common import TextIndexError
from encoding_library.core.config import RagConfig

DEFAULT_MAX_CONNECTIONS = RagConfig.postgres_max_connections
DEFAULT_WAIT_SECONDS = RagConfig.postgres_wait_seconds
DEFAULT_IDLE_SECONDS = RagConfig.postgres_idle_seconds
DEFAULT_MAX_AGE_SECONDS = RagConfig.postgres_max_age_seconds


def _now() -> tuple[float, float]:
    return time.monotonic(), time.time()


def _since(then: tuple[float, float]) -> float:
    return max(now - before for now, before in zip(_now(), then))


def _end(conn) -> None:
    try:
        conn.close()
    except Exception:
        pass


def _ended_by_the_other_side(conn) -> bool:
    try:
        poll = select.poll()
        poll.register(conn.fileno(), select.POLLIN)
        return bool(poll.poll(0))
    except Exception:
        return True


class _Kept:
    __slots__ = ("conn", "pid", "opened", "returned")

    def __init__(self, conn):
        self.conn, self.pid = conn, os.getpid()
        self.opened = self.returned = _now()


class Connections:
    def __init__(self, connect: Callable[[], Any], *, max_connections: int = DEFAULT_MAX_CONNECTIONS,
                 wait_seconds: float = DEFAULT_WAIT_SECONDS, idle_seconds: float = DEFAULT_IDLE_SECONDS,
                 max_age_seconds: float = DEFAULT_MAX_AGE_SECONDS):
        """`connect` returns a new connection each time; it is closed here."""
        if max_connections < 1 or wait_seconds < 0 or idle_seconds <= 0 or max_age_seconds <= 0:
            raise ValueError("max_connections is at least 1, the times are positive")
        self._connect = connect
        self._max, self._wait_seconds = int(max_connections), wait_seconds
        self._idle_seconds, self._max_age_seconds = idle_seconds, max_age_seconds
        self._closed = False
        self._inherited: list[_Kept] = []
        self._start()
        _EVERY.add(self)

    def _start(self) -> None:
        self._changed = threading.Condition()
        self._idle: list[_Kept] = []
        self._used = 0
        self._sweeper: Optional[threading.Timer] = None

    def _forget(self) -> None:
        """In a forked child: the parent's connections, kept so that they are
        never closed here, and a lock no thread of the parent's holds."""
        self._inherited += self._idle
        self._start()

    @contextmanager
    def one(self, *, fresh: bool = False) -> Iterator[Any]:
        """A connection for one call. `fresh`: a new one, after closing every
        idle one: what ended one connection may have ended them all."""
        kept = self._take(fresh)
        try:
            yield kept.conn
        finally:
            self._give_back(kept)

    def close(self) -> None:
        """Ends every connection: the idle ones now, one in use when its call ends. No call is served after."""
        with self._changed:
            self._closed = True
            idle, self._idle = self._idle, []
            sweeper, self._sweeper = self._sweeper, None
            self._changed.notify_all()
        if sweeper is not None:
            sweeper.cancel()
        for kept in idle:
            _end(kept.conn)

    def _take(self, fresh: bool) -> _Kept:
        ended: list[_Kept] = []
        deadline = time.monotonic() + self._wait_seconds
        try:
            with self._changed:
                while True:
                    if self._closed:
                        raise TextIndexError("postgres_connections_closed")
                    if fresh:
                        ended += self._idle
                        self._idle = []
                    while self._idle:
                        kept = self._idle.pop()
                        if self._remaining(kept) > 0 and not _ended_by_the_other_side(kept.conn):
                            self._used += 1
                            return kept
                        ended.append(kept)
                    if self._used < self._max:
                        self._used += 1
                        break
                    remaining = deadline - time.monotonic()
                    if remaining <= 0:
                        raise TextIndexError("postgres_connections_in_use", retriable=True)
                    self._changed.wait(remaining)
        finally:
            for kept in ended:
                _end(kept.conn)
        try:
            conn = self._connect()
            conn.prepare_threshold = None
            return _Kept(conn)
        except BaseException as e:
            self._free()
            if isinstance(e, TextIndexError) or not isinstance(e, Exception):
                raise
            raise TextIndexError("postgres_unavailable", retriable=True) from None

    def _give_back(self, kept: _Kept) -> None:
        if kept.pid != os.getpid():
            self._inherited.append(kept)
            return
        kept.returned = _now()
        if self._closed or not self._between_transactions(kept.conn) or self._remaining(kept) <= 0:
            _end(kept.conn)
            self._free()
            return
        with self._changed:
            self._used -= 1
            closed = self._closed
            if not closed:
                self._idle.append(kept)
                self._sweep_later()
            self._changed.notify()
        if closed:
            _end(kept.conn)

    def _free(self) -> None:
        with self._changed:
            self._used -= 1
            self._changed.notify()

    @staticmethod
    def _between_transactions(conn) -> bool:
        from psycopg.pq import TransactionStatus

        return not conn.closed and conn.info.transaction_status == TransactionStatus.IDLE

    def _remaining(self, kept: _Kept) -> float:
        """How long an idle connection may still be kept."""
        return min(self._max_age_seconds - _since(kept.opened), self._idle_seconds - _since(kept.returned))

    def _sweep_later(self) -> None:
        """With the lock held. One timer runs while a connection is idle."""
        if self._sweeper is None and self._idle:
            wait = max(0.0, min(self._remaining(kept) for kept in self._idle))
            sweeper = threading.Timer(wait, _sweep, (weakref.ref(self),))
            sweeper.daemon = True
            try:
                sweeper.start()
            except RuntimeError:  # no more threads, or the interpreter is ending: the next call closes what is old
                return
            self._sweeper = sweeper

    def _sweep(self) -> None:
        with self._changed:
            self._sweeper = None
            ended = [kept for kept in self._idle if self._remaining(kept) <= 0]
            self._idle = [kept for kept in self._idle if kept not in ended]
            self._sweep_later()
        for kept in ended:
            _end(kept.conn)


def _sweep(reference) -> None:
    connections = reference()
    if connections is not None:
        connections._sweep()


_EVERY: "weakref.WeakSet[Connections]" = weakref.WeakSet()


def _after_fork_in_child() -> None:
    for connections in list(_EVERY):
        connections._forget()


os.register_at_fork(after_in_child=_after_fork_in_child)
