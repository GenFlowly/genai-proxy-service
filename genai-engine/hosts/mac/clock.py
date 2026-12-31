"""The cloud's time on this Mac (ports/clock.py): with a clock an hour ahead, a change made here would win over
a newer one made elsewhere, and with one that is behind it would lose to an older one.

Every answer of our API says how far its clock is ahead of this Mac's (`x-cloud-ahead-ms`; the app measures it,
desktop-app/src/engine/cloud.ts). The last difference counts for what is written offline too, also after a
restart. A clock that is set while the sidecar runs shows against the time that went by since, which nothing
sets, and changes the difference by as much. A difference of a few seconds is none: an answer's date is in
whole seconds and was a while on its way, and times that go back with every other answer would do harm."""
import logging
import time
from typing import Callable

from hosts.mac.config import env_float
from hosts.mac.threads import in_thread

logger = logging.getLogger(__name__)

AHEAD_HEADER = "x-cloud-ahead-ms"
META_AHEAD = "cloud_clock_ahead_s"
RIGHT_WITHIN_S = env_float("ENGINE_CLOCK_RIGHT_WITHIN_S", 5.0)


def _steady() -> float:
    """Seconds that go by whatever the clock is set to, while the Mac sleeps too."""
    return time.clock_gettime(time.CLOCK_MONOTONIC_RAW)


class CloudClock:
    def __init__(self, database, wall: Callable[[], float] = time.time, steady: Callable[[], float] = _steady):
        self._db = database
        self._wall = wall
        self._steady = steady
        # The difference, and what the two clocks said when it was right.
        kept = database.meta(META_AHEAD)
        self._known = (float(kept or 0), wall(), steady())
        self._heard = kept is not None

    def ahead_s(self) -> float:
        ahead, wall, steady = self._known
        set_by = (self._wall() - wall) - (self._steady() - steady)
        return ahead - set_by if abs(set_by) > RIGHT_WITHIN_S else ahead

    def is_known(self) -> bool:
        """Whether our API's clock was ever heard here: until then a time written here is this Mac's own."""
        return self._heard

    async def heard(self, said_s: float) -> None:
        """Our API's clock was `said_s` ahead of this Mac's just now."""
        kept, ahead = self._known[0], self.ahead_s()
        if abs(said_s - ahead) > RIGHT_WITHIN_S:
            ahead = said_s if abs(said_s) > RIGHT_WITHIN_S else 0.0
        self._known = (ahead, self._wall(), self._steady())
        if ahead == kept and self._heard:
            return
        self._heard = True
        logger.info("This Mac's clock is %.0f s behind the cloud's", ahead)
        try:
            await in_thread(self._db.set_meta, META_AHEAD, str(ahead))
        except Exception as e:
            logger.warning("The difference to the cloud's clock was not kept (%s)", type(e).__name__)
