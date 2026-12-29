"""Searches beside the event loop.

One loop writes every reply of a server, so a call that waits inside it stops them all. A search waits for a
customer's vector DB and an embedding vendor: it runs here, in a thread of its own pool, so a slow one can't take
the threads the saves and the reads of our own tables use either. One customer holds at most PER_CUSTOMER of them.

A thread can't be stopped from outside. When its time is over, or its reply is cancelled, a search ends before its
next step: `check()` before a vendor's call, and `limited(client)`, whose every call checks and has the time that is
left as its own limit. The library repeats a failed call: vector_db_endpoints gives each try `in_time`, so none begins
after the search's time. An embedding vendor's client is kept by its limit: today's searches give it `whole_time()`,
the same for every search of a kind, and the unified index's vendors keep to the library's own time limit.
"""
import asyncio
import contextvars
import time
import weakref
from concurrent.futures import ThreadPoolExecutor
from contextlib import nullcontext
from typing import Any, Callable, Optional

THREADS = 16
PER_CUSTOMER = 4
# A cancelled reply waits this long for its search to end, which covers one in a local index.
_CANCEL_WAIT_SEC = 1.0


class SearchOutOfTime(Exception):
    """The search took longer than it may, or its reply was cancelled."""


class _TimeIsOver(BaseException):
    """SearchOutOfTime where the library would repeat an Exception."""


class _Search:
    def __init__(self, seconds: float):
        self.seconds = seconds
        self._deadline = time.monotonic() + seconds
        self._ended = False

    def end(self) -> None:
        self._ended = True

    def seconds_left(self) -> float:
        return 0.0 if self._ended else max(0.0, self._deadline - time.monotonic())


_threads = ThreadPoolExecutor(max_workers=THREADS, thread_name_prefix="search")
_slots: "weakref.WeakValueDictionary[tuple[asyncio.AbstractEventLoop, str], asyncio.Semaphore]" = weakref.WeakValueDictionary()
_running: set[asyncio.Task] = set()
_current: "contextvars.ContextVar[Optional[_Search]]" = contextvars.ContextVar("search_off_loop", default=None)


def check() -> Optional[float]:
    """The seconds the search of this thread has left, None outside one. Raises SearchOutOfTime when it has none."""
    search = _current.get()
    if search is None:
        return None
    left = search.seconds_left()
    if left <= 0:
        raise SearchOutOfTime("the search has no time left")
    return left


def whole_time() -> Optional[float]:
    """The seconds the search of this thread was given, however many are left; None outside one."""
    search = _current.get()
    return None if search is None else search.seconds


def in_time(fn: Callable) -> Callable:
    """`fn` with the time this thread's search has left as its `timeout`, for one try of the library's: out of time it
    raises what the library doesn't repeat. Outside a search `fn` is called as it is."""

    def one_try(*args, **kwargs):
        search = _current.get()
        if search is None:
            return fn(*args, **kwargs)
        left = search.seconds_left()
        if left <= 0:
            raise _TimeIsOver()
        try:
            return fn(*args, **{**kwargs, "timeout": min(left, kwargs.get("timeout") or left)})
        except Exception as error:
            if search.seconds_left() <= 0:
                raise _TimeIsOver() from error
            raise

    return one_try


def _in_time_or_out(fn: Callable) -> Callable:
    one_try = in_time(fn)

    def call(*args, **kwargs):
        try:
            return one_try(*args, **kwargs)
        except _TimeIsOver as over:
            raise SearchOutOfTime("the search has no time left") from over

    return call


# Methods of a Milvus client that reach no server and take no `timeout`.
_LOCAL_METHODS = {"close", "create_schema", "create_field_schema", "prepare_index_params"}


class _Limited:
    def __init__(self, client: Any, limit: Callable[[Callable], Callable]):
        self._client, self._limit = client, limit

    def __getattr__(self, name: str):
        attribute = getattr(self._client, name)
        if name.startswith("_") or name in _LOCAL_METHODS or not callable(attribute):
            return attribute
        return self._limit(attribute)


def limited(client: Any) -> Any:
    """`client` (a Milvus client, which waits without end by itself) within the time of this thread's search."""
    return _Limited(client, _in_time_or_out)


def limited_tries(client: Any) -> Any:
    """`client` for the library to wrap in its retries, each of them within the time of this thread's search."""
    return _Limited(client, in_time)


def _library_limit(search: _Search):
    """The limit for what the library requests by itself; an older one has none."""
    try:
        from encoding_library.core.net.time_limit import time_limit
    except ImportError:
        return nullcontext()
    return time_limit(search.seconds_left)


def _ended(task: asyncio.Task) -> None:
    _running.discard(task)
    if not task.cancelled():
        task.exception()  # nobody else reads it when the search was given up


async def search(customer_id: str, seconds: float, fn: Callable, *args, **kwargs) -> Any:
    """`fn(*args, **kwargs)` in a thread, for at most `seconds`, waiting for a free one included; then
    SearchOutOfTime."""
    this = _Search(seconds)
    context = contextvars.copy_context()
    context.run(_current.set, this)
    loop = asyncio.get_running_loop()
    slot = _slots.get((loop, customer_id))
    if slot is None:
        slot = _slots[(loop, customer_id)] = asyncio.Semaphore(PER_CUSTOMER)

    def work():
        check()
        try:
            with _library_limit(this):
                return fn(*args, **kwargs)
        except _TimeIsOver as over:
            raise SearchOutOfTime("the search has no time left") from over
        except Exception as error:
            if this.seconds_left() <= 0:
                raise SearchOutOfTime("the search has no time left") from error
            raise

    async def in_a_slot():
        async with slot:
            return await loop.run_in_executor(_threads, context.run, work)

    task = asyncio.create_task(in_a_slot())
    _running.add(task)
    task.add_done_callback(_ended)
    try:
        done, _ = await asyncio.wait({task}, timeout=seconds)
    except asyncio.CancelledError:
        this.end()
        await asyncio.wait({task}, timeout=_CANCEL_WAIT_SEC)
        raise
    if not done:
        this.end()
        raise SearchOutOfTime(f"the search took longer than {seconds:g} seconds")
    return task.result()
