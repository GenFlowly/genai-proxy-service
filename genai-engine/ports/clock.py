"""The time rows are stamped with (UA-890). A Mac's rows are compared with the cloud's by their times, and the
later stays, so a host whose clock may be wrong installs one that knows how far the cloud's is from it."""
import datetime
import time
from typing import Protocol

import ports


class ClockPort(Protocol):
    def ahead_s(self) -> float:
        """How many seconds the cloud's clock is ahead of this machine's."""

    def is_known(self) -> bool:
        """Whether that was ever measured."""


def ahead_s() -> float:
    clock = ports.installed("clock")
    return clock.ahead_s() if clock is not None else 0.0


def is_the_clouds() -> bool:
    """Whether what is written here is stamped in the cloud's time as the cloud said it."""
    clock = ports.installed("clock")
    return clock is not None and clock.is_known()


def at(instant: float) -> datetime.datetime:
    """An instant of this machine's clock, in the cloud's time."""
    return datetime.datetime.fromtimestamp(instant + ahead_s(), datetime.timezone.utc)


def now() -> datetime.datetime:
    """Now, in the cloud's time: what every row that is compared with the cloud's is stamped with."""
    return at(time.time())


def iso(instant: float, timespec: str = "microseconds") -> str:
    """UTC, as the proxy stamps rows (Instant.toString)."""
    return at(instant).isoformat(timespec=timespec).replace("+00:00", "Z")


def now_iso(timespec: str = "microseconds") -> str:
    return iso(time.time(), timespec)
