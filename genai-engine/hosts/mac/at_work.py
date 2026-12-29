"""The calls that wait for something before they write for an account, or are writing: a turn that waits for the
sync, a key its vendor checks, a file that is still coming. When the account's rows go from this Mac (api.py
`_leaving`), one that still waits is turned away, whenever it goes on, and one that writes is waited for. Whether
the account is leaving (sync.is_leaving) doesn't tell them: that ends with the removal once the app is somebody else."""
import asyncio
import contextlib
from typing import Iterator

from fastapi import HTTPException

from hosts.mac.identity import NOT_SIGNED_IN

_calls: set["Call"] = set()


class TurnedAway(HTTPException):
    def __init__(self):
        super().__init__(status_code=409, detail={"code": NOT_SIGNED_IN})


class Call:
    def __init__(self, partition: str):
        self.partition = partition
        self.turned_away = self.writing = False
        self.ended = asyncio.get_running_loop().create_future()

    def writes(self) -> None:
        """It has what it waited for and writes from here on, or its account went meanwhile (TurnedAway)."""
        if self.turned_away:
            raise TurnedAway()
        self.writing = True


@contextlib.contextmanager
def call(partition: str) -> Iterator[Call]:
    """Around all of the call's waits and writes. It says `writes()` between the two."""
    this = Call(partition)
    _calls.add(this)
    try:
        yield this
    finally:
        _calls.discard(this)
        if not this.ended.done():
            this.ended.set_result(None)


@contextlib.contextmanager
def writing(partition: str) -> Iterator[None]:
    """Around a call that writes from its start."""
    with call(partition) as this:
        this.writes()
        yield


def turn_away(partition: str) -> None:
    for waiting in _calls:
        if waiting.partition == partition and not waiting.writing:
            waiting.turned_away = True


async def written(partition: str, timeout_s: float) -> bool:
    """Whether the calls that write for the partition have ended, after `timeout_s` at most."""
    ends = [this.ended for this in _calls if this.partition == partition and this.writing]
    return not ends or not (await asyncio.wait(ends, timeout=timeout_s))[1]
