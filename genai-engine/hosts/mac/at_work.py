"""The calls that are under way, by the account they are for (create_app puts CallsAtWork around every
route). When the account's rows go from this Mac (api.py `_leaving`), they must not write for it any more, also once
the app is somebody else, when sync.is_leaving doesn't tell of it. So a call counts as writing from its start to its
answer, and the rows wait for it. Where it waits for long (its own body, the sync, a vendor), it says so with
`waiting()`: there the rows don't wait for it, and it is turned away when it goes on. A route that forgets to say so
only holds a removal up."""
import asyncio
import contextlib
import contextvars
import re
from typing import Iterator, Optional

from fastapi import HTTPException

from hosts.mac import identity

PAGE_CALLS = "/api/"
# The app's own for one account; its reads (counts and the like) write nothing.
ACCOUNT_CALLS = re.compile(r"/engine/partitions/([^/]+)/.")

_calls: set["Call"] = set()
_going: set[str] = set()  # the accounts whose rows go now
_current: contextvars.ContextVar[Optional["Call"]] = contextvars.ContextVar("call_at_work", default=None)


class TurnedAway(HTTPException):
    def __init__(self):
        super().__init__(status_code=409, detail={"code": identity.NOT_SIGNED_IN})


class Call:
    def __init__(self, partition: Optional[str]):
        self.partition = partition
        self.turned_away = partition in _going
        self._quiet = asyncio.Event()  # it waits, or has ended

    @property
    def writing(self) -> bool:
        return not self._quiet.is_set()

    async def quiet(self) -> None:
        await self._quiet.wait()

    def waits(self) -> None:
        self.turned_away = self.turned_away or self.partition in _going
        self._quiet.set()

    def writes(self) -> None:
        """It goes on, or its account went meanwhile (TurnedAway)."""
        if self.turned_away:
            raise TurnedAway()
        self._quiet.clear()

    @contextlib.contextmanager
    def waiting(self) -> Iterator[None]:
        self.waits()
        try:
            yield
        except Exception:
            self.writes()
            raise
        self.writes()


def current() -> Call:
    """The call this runs for; outside one, a call that is nobody's."""
    return _current.get() or Call(None)


@contextlib.contextmanager
def call(partition: str) -> Iterator[Call]:
    this = Call(partition)
    _calls.add(this)
    before = _current.set(this)
    try:
        yield this
    finally:
        _current.reset(before)
        _end(this)


def _end(this: Call) -> None:
    _calls.discard(this)
    this.waits()


@contextlib.contextmanager
def leaving(partition: str) -> Iterator[None]:
    """Around the removal of the account's rows, and what is ended before: none of its calls goes on."""
    _going.add(partition)
    try:
        for this in _calls:
            if this.partition == partition and not this.writing:
                this.turned_away = True
        yield
    finally:
        _going.discard(partition)


async def written(partition: str, timeout_s: float) -> bool:
    """Whether every call that writes for the partition now has ended or waits, after `timeout_s` at most."""
    writing = [this for this in _calls if this.partition == partition and this.writing]
    try:
        await asyncio.wait_for(asyncio.gather(*(this.quiet() for this in writing)), timeout_s)
    except asyncio.TimeoutError:
        return False
    return True


class CallsAtWork:
    """ASGI middleware, inside the app's others: a call is under way from its first byte until its answer begins. What it streams
    after that is its run's, which holds a removal up by itself."""

    def __init__(self, app):
        self.app = app

    async def __call__(self, scope, receive, send):
        partition = _partition_of(scope)
        if partition is None:
            return await self.app(scope, receive, send)
        with call(partition) as this:
            is_here = False

            async def received():
                nonlocal is_here
                if is_here or this not in _calls:
                    return await receive()
                with this.waiting():
                    message = await receive()
                is_here = not message.get("more_body")
                return message

            async def sent(message):
                if message["type"] == "http.response.start":
                    _end(this)
                await send(message)

            await self.app(scope, received, sent)


def _partition_of(scope) -> Optional[str]:
    if scope["type"] != "http":
        return None
    if not scope["path"].startswith(PAGE_CALLS):
        named = scope["method"] not in ("GET", "HEAD") and ACCOUNT_CALLS.match(scope["path"])
        return named[1] if named else None
    header = next((value for name, value in scope["headers"] if name.lower() == b"x-identity"), b"")
    try:
        return identity.parse(header.decode("latin-1")).partition
    except ValueError:
        return None
