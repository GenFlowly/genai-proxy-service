"""The semantic leg's store: chunk vectors, one collection per kind and model."""
import math
from typing import Mapping, Optional, Protocol, Sequence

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


class VectorIndex(Protocol):
    def upsert(self, partition: str, kind: str, spec: ModelSpec, rows: Sequence[VectorRow]) -> int:
        """Stores the rows; every earlier chunk of the items they carry is
        replaced. Creates the collection on first write, recording the model
        and its chunk parameters. The count written."""

    def delete(self, partition: str, kind: Optional[str] = None, *, keys: Optional[Sequence[str]] = None,
               model: Optional[str] = None) -> int:
        """Deletes a partition's rows: all, one kind's, or those of `keys`
        (which needs `kind`), in every model's collection or one."""

    def search(self, partition: str, spec: ModelSpec, vector: Sequence[float], *,
               kinds: Optional[Sequence[str]] = None, scopes: Optional[Sequence[str]] = None,
               parents: Optional[Sequence[str]] = None, top_k: int = 50,
               keys: Optional[Sequence[str]] = None) -> list[VectorHit]:
        """The partition's nearest chunks by cosine, in the order of `nearness`. One search
        asks one partition, whose vectors may be in a cluster of its own: the
        searcher's (core.search.hybrid). `keys`: only the items with
        these keys; there may be thousands. An empty filter list matches
        nothing; None does not filter.

        A store that does not record scopes, or parents, for a kind leaves
        that filter out for it: its hits carry None there, and it answers
        every candidate of a wider search, more than `top_k`. So a caller that
        filters on scopes or parents checks each hit against its own record of
        the chunk, as core.search.hybrid does through the text index. The
        partition, `kinds` and `keys` always hold."""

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

    def models(self, partition: str, *, kinds: Optional[Sequence[str]] = None, besides: Sequence[str] = ()) -> list[str]:
        """The ids of the models the partition has vectors of, in any of
        `kinds`. Those in `besides` are left out and not looked for."""

    def describe(self, kind: str, spec: ModelSpec, *, partition: Optional[str] = None) -> Optional[CollectionInfo]:
        """The collection's recorded model and chunk parameters, None when it
        does not exist. `partition` names whose store to look in, for an
        adapter that keeps each partition's collections apart (a customer's
        own cluster); the others ignore it."""
