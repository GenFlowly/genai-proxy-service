"""Searches beside the event loop.

One loop writes every reply of a server, so a call that waits inside it stops them all. A search waits for a
customer's vector DB and an embedding vendor: it runs here, in a thread of its own pool, so a slow one can't take
the threads the saves and the reads of our own tables use either. One customer holds at most PER_CUSTOMER of them.

A thread can't be stopped from outside. When its time is over, or its reply is cancelled, a search ends before its
next step: `check()` before a vendor's call, and `limited(client)`, whose every call checks and has the time that is
left as its own limit.
"""
import asyncio
import contextvars
import time
import weakref
from concurrent.futures import ThreadPoolExecutor
from typing import Any, Callable, Optional

THREADS = 16
PER_CUSTOMER = 4
# A cancelled reply waits this long for its search to end, which covers one in a local index.
_CANCEL_WAIT_SEC = 1.0


class SearchOutOfTime(Exception):
    """The search took longer than it may, or its reply was cancelled."""


class _Search:
    def __init__(self, seconds: float):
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


class _Limited:
    def __init__(self, client: Any):
        self._client = client

    def __getattr__(self, name: str):
        method = getattr(self._client, name)

        def call(*args, **kwargs):
            left = check()
            return method(*args, **kwargs) if left is None else method(*args, **{"timeout": left, **kwargs})

        return call


def limited(client: Any) -> Any:
    """`client` (a Milvus client, which waits without end by itself) within the time of this thread's search."""
    return _Limited(client)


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
        return fn(*args, **kwargs)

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
