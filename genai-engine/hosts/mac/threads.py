"""Storage calls that a cancelled task doesn't cut in half."""
import asyncio
from typing import Awaitable, Callable


async def to_end(call: Awaitable):
    """Awaits the call, but a cancelled task ends only once the call has, however often it is cancelled.
    A database call cut off between two awaits leaves its cursor or transaction open, and with it the file locked."""
    call = asyncio.ensure_future(call)
    try:
        return await asyncio.shield(call)
    except asyncio.CancelledError:
        while not call.done():
            try:
                await asyncio.wait([call])
            except asyncio.CancelledError:
                pass
        raise


async def in_thread(fn: Callable, *args, **kwargs):
    """asyncio.to_thread to its end: whoever removes an account waits for that, so nothing is written after the
    rows went."""
    return await to_end(asyncio.to_thread(fn, *args, **kwargs))
