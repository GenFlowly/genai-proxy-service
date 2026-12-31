"""What was made of an item before its embedding was cut short.

A long item takes several requests of its vendor. When a later one is refused,
the vectors of the earlier ones are paid for and cannot be stored: a search
would show half an item. They are kept here for its next try, in this process
only and never more than a number of chunks, as the 32-bit numbers the vector
stores hold. A process that does not have them begins the item anew.

The items share the room. One that has begun keeps its place until it is done,
with all it may need: items that pushed each other out would be bought again and
again, and none would come to its end. An item for which there was no room is
not bought before there is. One that has got no further for STALE_SECONDS gives
its place to who needs it.
"""
import hashlib
import threading
from array import array
from dataclasses import dataclass, field, replace
from typing import Optional, Sequence

from encoding_library.core.pipeline.stores import PendingItem
from encoding_library.core.registry import ModelSpec


def _digest(texts: Sequence[str]) -> bytes:
    out = hashlib.sha256()
    for text in texts:
        raw = text.encode("utf-8", "surrogatepass")
        out.update(len(raw).to_bytes(8, "big"))
        out.update(raw)
    return out.digest()


# Longer than any wait between two tries that cost nothing.
STALE_SECONDS = 2 * 3600.0
MOST_TURNED_AWAY = 10_000


@dataclass(frozen=True)
class _Part:
    """`needs`: the chunks to be kept when only the last is missing. `grew`: when it last got further."""
    needs: int
    grew: float
    version: int
    model: str
    texts: bytes = field(repr=False)
    chunks: int
    dims: int
    numbers: array = field(repr=False)


class Progress:
    """The vectors of the first chunks of items, by item, of `most` chunks together."""

    def __init__(self, most: int):
        self.most = most
        self._parts: dict[tuple[str, str, str], _Part] = {}
        # The items that were cut short when there was no room, the latest last.
        self._turned_away: dict[tuple[str, str, str], None] = {}
        self._lock = threading.Lock()

    def _has_room(self, item: PendingItem, chunks: int, now: float) -> bool:
        others = [(part.grew, key, part.needs) for key, part in self._parts.items() if key != item.item]
        over = min(chunks, self.most) + sum(needs for _, _, needs in others) - self.most
        for grew, key, needs in sorted(others):
            if over <= 0 or now - grew <= STALE_SECONDS:
                break
            del self._parts[key]
            over -= needs
        return over <= 0

    def waits(self, item: PendingItem, chunks: int, now: float) -> bool:
        """Whether the item, of so many chunks, was cut short when there was
        no room for it, and there is none yet: it would be bought in vain."""
        with self._lock:
            return item.item in self._turned_away and not self._has_room(item, chunks, now)

    def take(self, item: PendingItem, spec: ModelSpec, texts: Sequence[str]) -> list[Sequence[float]]:
        """The vectors kept of the item's first chunks; none when they are of
        another version, another model or other texts."""
        with self._lock:
            part = self._parts.get(item.item)
        if part is None or (part.version, part.model, part.dims) != (item.version, spec.id, spec.dims):
            return []
        if part.chunks >= len(texts) or part.texts != _digest(texts[:part.chunks]):
            return []
        return [part.numbers[at:at + part.dims].tolist() for at in range(0, len(part.numbers), part.dims)]

    def keep(self, item: PendingItem, spec: ModelSpec, texts: Sequence[str], vectors: Sequence[Sequence[float]],
             now: float) -> bool:
        """Keeps the vectors of the item's first chunks in place of what was
        kept of it. False when there is no room for the item."""
        if not vectors or len(vectors) > self.most or any(len(vector) != spec.dims for vector in vectors):
            return False
        numbers = array("f")
        for vector in vectors:
            numbers.extend(vector)
        part = _Part(min(len(texts), self.most), now, item.version, spec.id, _digest(texts[:len(vectors)]), len(vectors),
                     spec.dims, numbers)
        with self._lock:
            if not self._has_room(item, len(texts), now):
                self._parts.pop(item.item, None)
                self._turned_away[item.item] = None
                if len(self._turned_away) > MOST_TURNED_AWAY:
                    del self._turned_away[next(iter(self._turned_away))]
                return False
            before = self._parts.get(item.item)
            if before is not None and (before.version, before.model) == (part.version, part.model) and (
                    part.chunks <= before.chunks):
                part = replace(part, grew=before.grew)
            self._parts[item.item] = part
        return True

    def forget(self, partition: str, kind: Optional[str] = None, key: Optional[str] = None) -> None:
        with self._lock:
            for items in (self._parts, self._turned_away):
                for item in [item for item in items
                             if item[0] == partition and kind in (None, item[1]) and key in (None, item[2])]:
                    del items[item]

    def __len__(self) -> int:
        """The chunks there are vectors of."""
        with self._lock:
            return sum(part.chunks for part in self._parts.values())
