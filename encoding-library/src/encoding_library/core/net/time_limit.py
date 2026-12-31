"""How long requests may still take.

A host that is stopped at a limit gives its calls a deadline. It holds for
every request made within `time_limit`, however deep below, in the same thread
or task: whoever makes requests gives each no more time than `seconds_left()`
and begins none for which that is too little. For a request to a vendor
`OutOfTime` says so. It says nothing of the vendor, the key or what was asked.

A write to a store may go on past the deadline, or what was bought before it
would be lost: `seconds_for` tells how long.
"""
import math
from contextlib import contextmanager
from contextvars import ContextVar
from typing import Callable, Iterator

from encoding_library.core.embed.protocol import EmbeddingError

# With less left no request is begun.
LEAST_SECONDS = 1.0

_left: ContextVar[Callable[[], float]] = ContextVar("seconds_left", default=lambda: math.inf)


class OutOfTime(EmbeddingError):
    """`cut`: the request was sent, and its answer did not come in time."""

    def __init__(self, vendor: str, *, cut: bool):
        super().__init__("out_of_time", f"{vendor}: no time left")
        self.cut = cut


@contextmanager
def time_limit(left: Callable[[], float], *, instead: bool = False) -> Iterator[None]:
    """`left` tells the seconds that are left. Within another limit the
    shorter one holds; with `instead` this one does."""
    before = _left.get()
    token = _left.set(left if instead else lambda: min(before(), left()))
    try:
        yield
    finally:
        _left.reset(token)


@contextmanager
def keep_back(seconds: float) -> Iterator[None]:
    """All but the last `seconds` of what is left, for a step others follow that must not go without."""
    before = _left.get()
    with time_limit(lambda: before() - seconds):
        yield


def seconds_left() -> float:
    return _left.get()()


def seconds_for(most: float, *, past: float = 0.0) -> float:
    """The seconds a request has that may take `most` of them, and go on for
    `past` seconds after the deadline. None are left when it is not above 0."""
    return min(most, seconds_left() + past)
