"""The run_events of a run's workflow, written beside it, so that no reply waits for its database.

A statement takes as long as the database is far, and a model writes many pieces of text in that time. So one task per
run writes: each statement takes along, in order, all that has come since the one before it began. It writes the first
event at once and is idle while nothing comes.

Pieces of text that follow each other become one event of the same shape; every other event stays as it is. How they
fall together differs from one attempt of a run to the next, so nothing that DBOS records may depend on it.
"""
import asyncio
import contextlib
import json
import logging
import time
from typing import AsyncIterator

from dbos._error import DBOSWorkflowCancelledError

import run_events
from activity.schema import STEP_END
from encoding_library.observability import observe

logger = logging.getLogger(__name__)

# How much one run holds, as JSON, while the database is slow: past it the run waits for the next writes.
MAX_HELD_CHARS = 1_000_000
# A text event grows to about this much.
MAX_TEXT_CHARS = 8_000


class EventWriter:
    def __init__(self, run_id: str):
        self._run_id = run_id
        self._held: list = []  # an event's JSON, or the list of the pieces that become one text event
        self._chars = self._text_chars = self._pieces = 0
        self._terminal = False
        self._task: asyncio.Task | None = None

    async def publish(self, event: dict, terminal: bool = False) -> None:
        """Adds one event. The run's last one, one that waits for a person and a step's end return when they are
        written, with everything before them; any other at once. Raises what a write raised: the run ends with it."""
        self._raise_failure()
        self._hold(event)
        self._terminal = terminal
        if self._task is None or self._task.done():
            self._task = asyncio.create_task(self._write(), name=f"run-events-{self._run_id}")
        if terminal or "awaiting_input" in event or (event.get("activity") or {}).get("type") == STEP_END \
                or self._chars >= MAX_HELD_CHARS:
            await self.written()
        else:
            await asyncio.sleep(0)  # a stream that is always ahead leaves the writer, and other runs, their turn

    async def written(self) -> None:
        """Returns when everything published is in the database."""
        if self._task is not None:
            await asyncio.wait({self._task})
        self._raise_failure()

    async def drop(self, cancel: bool = False) -> None:
        """Writes nothing more. Returns when no write is under way, which `cancel` cuts short."""
        self._held.clear()
        if self._task is None:
            return
        if cancel:
            self._task.cancel()
        while not self._task.done():
            with contextlib.suppress(asyncio.CancelledError):
                await asyncio.wait({self._task})
        if not self._task.cancelled():
            self._task.exception()  # nobody waits for these events any more

    def _raise_failure(self) -> None:
        if self._task is not None and self._task.done():
            self._task.result()

    def _hold(self, event: dict) -> None:
        self._pieces += 1
        text = event.get("content") if len(event) == 1 else None
        if isinstance(text, str):
            if not (self._held and isinstance(self._held[-1], list) and self._text_chars < MAX_TEXT_CHARS):
                self._held.append([])
                self._text_chars = 0
            self._held[-1].append(text)
            self._text_chars += len(text)
            self._chars += len(text)
        else:
            # As JSON at once: the graph may go on changing what the event refers to.
            self._held.append(json.dumps(event))
            self._chars += len(self._held[-1])

    async def _write(self) -> None:
        while self._held:
            events = [json.dumps({"content": "".join(e)}) if isinstance(e, list) else e for e in self._held]
            pieces, terminal = self._pieces, self._terminal
            self._held = []
            self._chars = self._pieces = 0
            begun = time.perf_counter()
            await run_events.append(self._run_id, events, terminal)
            observe("run_event_write_duration_seconds", time.perf_counter() - begun)
            observe("run_event_write_pieces", pieces)


@contextlib.asynccontextmanager
async def events_of(run_id: str) -> AsyncIterator[EventWriter]:
    """The run's writer. Everything it was given is written when the block ends, and when it fails, so that a reader
    has what came before the failure. Of a run that is stopped nothing more is written: its events are deleted."""
    writer = EventWriter(run_id)
    try:
        yield writer
        await writer.written()
    except DBOSWorkflowCancelledError:
        await writer.drop()
        raise
    except Exception:
        try:
            await writer.written()
        except Exception:
            logger.warning("Run %s: its last events can't be written", run_id, exc_info=True)
        raise
    except BaseException:
        await writer.drop(cancel=True)
        raise
