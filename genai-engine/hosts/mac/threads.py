"""Storage calls off the loop, for work that may be cancelled."""
import asyncio
from typing import Callable


async def in_thread(fn: Callable, *args, **kwargs):
    """asyncio.to_thread, but a cancelled task ends only once the storage call it is in has, however often it
    is cancelled: whoever removes an account waits for that, so nothing is written after the rows went."""
    call = asyncio.ensure_future(asyncio.to_thread(fn, *args, **kwargs))
    try:
        return await asyncio.shield(call)
    except asyncio.CancelledError:
        while not call.done():
            try:
                await asyncio.wait([call])
            except asyncio.CancelledError:
                pass
        raise
