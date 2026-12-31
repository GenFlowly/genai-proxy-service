"""The semantic leg's store: chunk vectors, labelled with their partition, kind and model.

A store may keep the vectors of a family's models (ModelSpec.family) together:
what is asked for one of them is then answered for all, a write of one
replaces the item's vectors of any, and `models` names one of them."""
import math
from typing import Callable, Mapping, Optional, Protocol, Sequence

from encoding_library.core.registry import ModelSpec
from encoding_library.core.types import ChunkRef, CollectionInfo, VectorHit, VectorRow

# Cosines on the same thousandth are a tie: a store that keeps a vector in 16 bits may be as much as 1e-3 off.
COSINE_STEPS = 1000


def nearness(hit: VectorHit) -> tuple:
    """Sorts the nearest first, and a tie by the chunk's own name. Past its
    thousandths a cosine is the rounding of the store that answered. For the
    order only: a floor is held against `hit.cosine`, and that is what a result says."""
    steps = round(hit.cosine * COSINE_STEPS) if math.isfinite(hit.cosine) else -math.inf
    return -steps, hit.ref.key, hit.ref.n, hit.ref.kind


def _bare(text: str) -> str:
    """Without its white space, which the splitters keep or drop as they like."""
    return "".join(text.split())


def _joined(parts: Sequence[str]) -> str:
    """The text that was cut into `parts`, each of which may begin with the end of the one before."""
    whole = ""
    for part in parts:
        # How much of the part the text ends with: the prefix function of `part`, a mark, the text's end.
        both = f"{part}\0{whole[-len(part):] if part else ''}"
        reach = [0] * len(both)
        for at in range(1, len(both)):
            length = reach[at - 1]
            while length and both[at] != both[length]:
                length = reach[length - 1]
            reach[at] = length + (both[at] == both[length])
        whole += part[min(reach[-1], len(part)) if whole and part else 0:]
    return whole


def covers(text: str, chunks: Sequence[str]) -> bool:
    """Whether `chunks`, in their order, are all of the text and nothing else,
    however it was cut and however much of one chunk the next repeats."""
    whole, end = _bare(text), 0
    for chunk in map(_bare, chunks):
        # The last place that leaves no gap: what is before `end` is covered whichever is taken.
        at = whole.rfind(chunk, max(0, end - len(chunk)), end + len(chunk))
        if at < 0 or at > end:
            return False
        end = max(end, at + len(chunk))
    return end == len(whole)


class CurrentText:
    """What an item says now, by its chunks: tells the stored rows made from it from those of a text it had before."""

    def __init__(self, version: int, chunks: Sequence[str]):
        self.version = version
        self._chunks = chunks
        self._whole: Optional[str] = None

    def has(self, version: Optional[int], text: Optional[str]) -> bool:
        """Whether a row says nothing the item does not. By the row's text
        where the store keeps it, however it was cut, else by its version; of
        a row with neither nobody can tell. One of a later version is not judged."""
        if version is not None and version > self.version:
            return True
        if not text:
            return version == self.version
        if self._whole is None:
            self._whole = _joined([_bare(chunk) for chunk in self._chunks])
        return _bare(text) in self._whole


class VectorIndex(Protocol):
    def upsert(self, partition: str, kind: str, spec: ModelSpec, rows: Sequence[VectorRow]) -> int:
        """Stores the rows; every earlier chunk of the items they carry is
        replaced. Records the model and its chunk parameters. The count written."""

    def ready(self, partition: str, spec: ModelSpec) -> None:
        """Asked before vectors are bought. Raises when the store is away, or
        would certainly refuse to write the partition's vectors of the model.
        What such a write needs is made."""

    def delete(self, partition: str, kind: Optional[str] = None, *, keys: Optional[Sequence[str]] = None,
               model: Optional[str] = None) -> int:
        """Deletes a partition's rows: all, one kind's, or those of `keys`
        (which needs `kind`), of every model or one."""

    def delete_outdated(self, partition: str, kind: str, items: Mapping[str, CurrentText], *, besides: ModelSpec,
                        sure: Callable[[], bool]) -> int:
        """Deletes the vectors that the items named have in other models than
        `besides` (and its family's, where they are together), where a row of
        theirs there is not of the text they have now. The count deleted. `sure` is asked once, when there is something
        to delete, right before: nothing goes when it says no. A row that
        cannot be deleted without a danger to another partition's stays."""

    def search(self, partition: str, spec: ModelSpec, vector: Sequence[float], *,
               kinds: Optional[Sequence[str]] = None, scopes: Optional[Sequence[str]] = None,
               parents: Optional[Sequence[str]] = None, top_k: int = 50,
               keys: Optional[Sequence[str]] = None) -> list[VectorHit]:
        """The partition's nearest chunks by cosine, in the order of `nearness`. One search
        asks one partition, whose vectors may be in a cluster of its own: the
        searcher's (core.search.hybrid). `keys`: only the items with
        these keys; there may be thousands. An empty filter list matches
        nothing; None does not filter. Every filter always holds."""

    def texts(self, partition: str, refs: Sequence[ChunkRef], spec: ModelSpec) -> Mapping[ChunkRef, str]:
        """The texts of a few of the partition's chunks, where the store was given them with their
        vectors (VectorRow.text) and keeps them. A chunk it has no text of, or
        of another partition, is left out, so a store that keeps none answers {}. No search answers
        texts itself: a wide one reads thousands of hits to show ten."""

    def count(self, partition: str, spec: ModelSpec, kind: Optional[str] = None) -> int: ...

    def versions(self, partition: str, spec: ModelSpec, kind: str, keys: Sequence[str]) -> dict[str, Optional[int]]:
        """Which of the partition's items named by `keys` have vectors of the
        model, with the version those were made from: None when the store
        records no version for the kind."""

    def holds(self, partition: str, spec: ModelSpec, kind: str, key: str, made_from: str, chunks: int) -> bool:
        """Whether the item's rows of the model are the ones of a write that
        said `made_from` (VectorRow.made_from), all `chunks` of them and no
        other. False when the store cannot tell."""

    def keys(self, partition: str, kind: str, *, parent: Optional[str] = None) -> dict[str, Optional[str]]:
        """Every item of a kind that has vectors for the partition, of any
        model, with the parent they were stored under: None where they had
        none, or the store records none for the kind. `parent`: only the items
        stored under it, so none where the store does not record it."""

    def models(self, partition: str, *, kinds: Optional[Sequence[str]] = None,
               besides: Sequence[ModelSpec] = ()) -> list[str]:
        """The ids of the models the partition has vectors of, in any of
        `kinds`. Those in `besides` are left out and not looked for."""

    def describe(self, kind: str, spec: ModelSpec, *, partition: Optional[str] = None) -> Optional[CollectionInfo]:
        """The recorded model and chunk parameters of a kind's vectors, None
        when there are none. Where a later write had others, a store may answer
        those of any. `partition` names whose store to look in, for an
        adapter that keeps each partition's collections apart (a customer's
        own cluster); the others ignore it."""
