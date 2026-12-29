"""The source of truth for items: what the index is built from and checked against."""
from typing import Optional, Protocol, Sequence

from encoding_library.core.types import Doc, Hit, Item


class ParentUnknown(LookupError):
    """The store finds the item under its parent only, and was not told it."""


class RecordStore(Protocol):
    def load(self, partition: str, kind: str, key: str, parent: Optional[str] = None) -> Optional[Doc]:
        """The item as a document to index, None when it is gone, deleted or
        not indexable. Reads are scoped by the partition. `parent` is the
        item's Doc.parent: a caller that knows it passes it, since a store may
        key an item under its parent and be unable to find it by key alone."""

    def exists(self, partition: str, kind: str, key: str, version: Optional[int] = None,
               parent: Optional[str] = None) -> bool:
        """Whether the item is still there (at `version`, when given). What
        has a record no more is removed from the index, so False means that
        the store knows it: it serves the kind, and has no such item. An item
        of a kind it does not serve is there for all it can tell, and so is
        one that lies under another parent than `parent`, which only says
        where to look. A store that can look nowhere else trusts it, and
        raises ParentUnknown when it needs one and has none."""

    def hydrate(self, partitions: Sequence[str], hits: Sequence[Hit]) -> list[Item]:
        """Hits as results, in order: titled, and in the scope they are in
        now (Item.scope); items the partition may not see (archived, deleted,
        another owner's) dropped. A hit may name an item only a vector store
        still knows, with no text: this answer is all that says it exists."""
