"""The keyword leg's store: every chunk's text, findable the moment it is written."""
from typing import Optional, Protocol, Sequence

from encoding_library.core.types import Chunk, ChunkRef, Doc, StoredChunk, TextHit


class TextIndex(Protocol):
    def put(self, doc: Doc, chunks: Sequence[Chunk]) -> None:
        """The item's chunks from now on (its earlier ones go). A put of an
        older `doc.version` than the stored one changes nothing."""

    def remove(self, partition: str, kind: str, key: str) -> int:
        """Removes an item's chunks; the count removed."""

    def remove_partition(self, partition: str) -> int: ...

    def search(self, partitions: Sequence[str], terms: Sequence[str], *, kinds: Optional[Sequence[str]] = None,
               scopes: Optional[Sequence[str]] = None, parents: Optional[Sequence[str]] = None,
               limit: int = 50, match_all: bool = True, identifier_words: Sequence[str] = (),
               keys: Optional[Sequence[str]] = None) -> list[TextHit]:
        """Chunks holding the terms (core.search.terms.query_terms), best first.

        `match_all`: a chunk must hold every term, the last also as a prefix
        (a search bar being typed in). Otherwise a chunk holding any term
        matches, the ones holding more of them first.
        `identifier_words` (core.search.terms.identifier_words): chunks whose
        identifiers hold every word as a substring follow, while there is room.
        `matched_terms` of every hit, an identifier hit's too, is
        core.search.terms.matched_terms(text, terms, prefix_last=match_all).
        `keys`: only the items with these keys; there may be thousands.
        An empty filter list matches nothing; None does not filter."""

    def chunks(self, partition: str, kind: str, key: str) -> list[StoredChunk]:
        """The item's stored chunks in order (what gets embedded later)."""

    def get(self, refs: Sequence[ChunkRef]) -> list[StoredChunk]:
        """The stored chunks for these refs; a missing one is left out."""

    def version(self, partition: str, kind: str, key: str) -> Optional[int]:
        """The stored version of an item, None when it has no chunks."""

    def items(self, partition: str, kind: str, *, parent: Optional[str] = None, after: Optional[str] = None,
              limit: int = 500) -> list[tuple[str, int]]:
        """A page of the partition's items of a kind, as (key, version): the
        first `limit` in the store's own fixed order that come after the key
        `after`. A page shorter than `limit` is the last. `parent`: only the
        items put under it (Doc.parent)."""

    def count(self, partition: str, kind: Optional[str] = None) -> int:
        """Chunks held for the partition (of one kind)."""
