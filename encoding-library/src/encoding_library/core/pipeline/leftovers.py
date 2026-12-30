"""The second pass of a deletion.

A process that was writing an item while it was deleted takes back what it
wrote; one that ends in between leaves it: the text, or the vectors, of an item
that is gone. These calls find that. They run when no process of that time can
still be writing, and by then the customer may have saved the same items again,
or others. So unlike the deletion they take nothing on the caller's word: each
item is asked for first, and one that is there is left as it is.

The record store says what is there. Without one the text index does, and only
vectors without a text are left over. An item saved again between the question
and the removal is asked for once more after it, and put back.

Nor is the parent taken on the caller's word: a text says under which one its
item was stored. An item without a text loses its vectors only, so that a save
beside this, under the parent it really has, keeps its text to be found by.

A queue row whose item has no text embeds nothing. The workers close one, but
never come to a customer without a target, as a deleted one is: the pass over
all of a kind closes those too, whatever the records say.
"""
import logging
from dataclasses import dataclass
from typing import TYPE_CHECKING, Iterable, Optional, Sequence

from encoding_library.core import metrics
from encoding_library.core.pipeline import batch, ingest
from encoding_library.core.pipeline.stores import PendingItem
from encoding_library.core.records import ParentUnknown
from encoding_library.core.types import ChunkRef, EmbedTarget

if TYPE_CHECKING:
    from encoding_library.core.rag import Rag

logger = logging.getLogger(__name__)

# Where a page starts: among the items the text index holds, or among those that have vectors.
_TEXTS, _VECTORS = "text", "vectors"


@dataclass(frozen=True)
class LeftoverReport:
    """One page of a pass. Of the items it `looked` at, `removed` were gone
    and are out of both indexes and the queue: `text` chunks and `vectors`
    rows. `again`: of those, saved again meanwhile and put back. `unknown`:
    left alone, since their record is found under a parent only and nothing
    names it. `next` is where the next page starts, None after the last."""
    looked: int = 0
    removed: int = 0
    text: int = 0
    vectors: int = 0
    again: int = 0
    unknown: int = 0
    next: Optional[str] = None


def remove_leftovers(rag: "Rag", partition: str, kind: str, *, key: Optional[str] = None, parent: Optional[str] = None,
                     target: Optional[EmbedTarget] = None, targets: Optional[batch.TargetResolver] = None,
                     after: Optional[str] = None, limit: int = 500, now: Optional[float] = None) -> LeftoverReport:
    """Removes what is left of the partition's items of a kind that are gone:
    of all, a page at a time, of those under `parent`, or of the one with
    `key`, whose record is looked for under `parent`. `target` is the
    partition's: what is put back is embedded with it, and
    `targets` is asked as in `ingest`."""
    rag.kind(kind)
    if limit < 1:
        raise ValueError("limit is at least 1")
    if key is not None:
        items, following = {key: parent}, None
    else:
        items, following = _page(rag, partition, kind, parent, after, limit)
    parents = _parents(rag, partition, kind, items) if items else {}
    removed = text = vectors = again = unknown = 0
    for one, under in items.items():
        under = parents.get(one) or under
        try:
            if _is_there(rag, partition, kind, one, under):
                continue
        except ParentUnknown:
            if key is not None:
                raise
            unknown += 1
            continue
        report = _remove(rag, partition, kind, one, with_text=one in parents)
        removed += bool(report.text or report.vectors or report.pending)
        text += report.text
        vectors += report.vectors
        again += _put_back(rag, partition, kind, one, under, target, targets, now)
    if unknown:
        logger.warning("Items whose record cannot be looked up without its parent were left alone: items=%d", unknown)
    whole = key is None and parent is None and following is None
    bare = len(_close_bare_rows(rag, partition, kind, limit) - items.keys()) if whole else 0
    return LeftoverReport(len(items) + bare, removed + bare, text, vectors, again, unknown, following)


def _page(rag: "Rag", partition: str, kind: str, parent: Optional[str], after: Optional[str],
          limit: int) -> tuple[dict[str, Optional[str]], Optional[str]]:
    """The items to look at, each with the parent it was stored under where
    that is known, and where the next page starts."""
    stage, _, last = (after or f"{_TEXTS}:").partition(":")
    if stage not in (_TEXTS, _VECTORS):
        raise ValueError("after is the `next` of an earlier report")
    if stage == _TEXTS:
        # Without a record store an item that has a text is there.
        if rag.records is None:
            return {}, f"{_VECTORS}:"
        page = rag.text.items(partition, kind, parent=parent, after=last or None, limit=limit)
        return {key: None for key, _ in page}, f"{_TEXTS}:{page[-1][0]}" if len(page) == limit else f"{_VECTORS}:"
    if rag.vectors is None:
        return {}, None
    stored = rag.vectors.keys(partition, kind, parent=parent)
    keys = sorted(key for key in stored if key > last)
    page = keys[:limit]
    alone = {key: stored[key] for key in page if rag.text.version(partition, kind, key) is None}
    return alone, f"{_VECTORS}:{page[-1]}" if len(keys) > limit else None


def _parents(rag: "Rag", partition: str, kind: str, keys: Iterable[str]) -> dict[str, Optional[str]]:
    """The items that have a text, each with the parent it was stored under."""
    return {chunk.ref.key: chunk.parent for chunk in rag.text.get([ChunkRef(partition, kind, key, 0) for key in keys])}


def _is_there(rag: "Rag", partition: str, kind: str, key: str, parent: Optional[str]) -> bool:
    if rag.records is None:
        return rag.text.version(partition, kind, key) is not None
    return rag.records.exists(partition, kind, key, parent=parent)


def _remove(rag: "Rag", partition: str, kind: str, key: str, *, with_text: bool) -> ingest.DeleteReport:
    if rag.records is not None and with_text:
        return ingest.delete(rag, partition, kind, key)
    # A text put since says whose the item is, or is all there is of it, and its queue row is what embeds it. A row
    # without a text is closed by the workers.
    rag.progress.forget(partition, kind, key)
    vectors = rag.vectors.delete(partition, kind, keys=[key]) if rag.vectors is not None else 0
    metrics.count(metrics.CHUNKS_DELETED, vectors, store=batch.STORE_VECTORS, kind=kind)
    return ingest.DeleteReport(vectors=vectors)


def _close_bare_rows(rag: "Rag", partition: str, kind: str, at_once: int) -> set[str]:
    """Closes the queue rows of the kind whose items have no text; the items' keys."""
    rows = rag.pending.of_kind(partition, kind) if rag.pending is not None else []
    closed: set[str] = set()
    for start in range(0, len(rows), at_once):
        some = rows[start:start + at_once]
        with_text = _parents(rag, partition, kind, [row.key for row in some])
        closed.update(row.key for row in some if row.key not in with_text and not batch.close_without_text(rag, row))
    return closed


def _put_back(rag: "Rag", partition: str, kind: str, key: str, parent: Optional[str], target: Optional[EmbedTarget],
              targets: Optional[batch.TargetResolver], now: Optional[float]) -> bool:
    """Undoes the removal of an item that was saved again before it was done.
    One saved after this question has written nothing yet that is gone now.
    Its queue row goes first: a process that has stored its vectors before the
    removal, and comes to close the row after it, then finds that it cannot."""
    if rag.records is not None:
        doc = rag.records.load(partition, kind, key, _parents(rag, partition, kind, [key]).get(key) or parent)
        if doc is None:
            return False
        if target is not None and rag.pending is not None:
            rag.pending.cancel(partition, kind, key)
        return not ingest.ingest(rag, doc, target=target, targets=targets, now=now).deleted
    version = rag.text.version(partition, kind, key)
    if version is None:
        return False
    if target is not None and rag.pending is not None:
        rag.pending.cancel(partition, kind, key)
        batch.queue_item(rag, PendingItem(partition, kind, key, version, rag.mode_for(kind), queued_at=now or 0.0))
    return True


def remove_leftover_vectors(rag: "Rag", partition: str, kind: str, *, target: Optional[EmbedTarget] = None,
                            now: Optional[float] = None) -> ingest.DeleteReport:
    """`delete_vectors` once more, if the kind still may not be embedded: a
    permission given since is a reason to keep every vector there is. An
    error of the permission is raised, and nothing was removed on a guess."""
    rag.kind(kind)
    allowed = batch.may_embed(rag, partition, kind)
    if allowed is None:
        raise ingest.PermissionUnknown(batch.CONSENT_UNKNOWN)
    if allowed:
        return ingest.DeleteReport()
    report = ingest.delete_vectors(rag, partition, kind)
    if target is not None and rag.pending is not None and rag.vectors is not None:
        # Permission given meanwhile: the host queued what had no vectors then, and these had.
        after = None
        while True:
            after = ingest.queue_missing(rag, partition, kind, target, after=after, now=now).next
            if after is None:
                break
    return report


def end_jobs(rag: "Rag", partition: str, targets: Sequence[EmbedTarget], now: Optional[float] = None) -> ingest.DeleteReport:
    """Goes on with the batch jobs a deletion of the partition has ended: each
    one's vendor is asked to delete it, with those of the `targets` that are
    of that vendor. A job that items wait for is left alone, and so is one
    that is being sent."""
    return ingest.end_jobs(rag, partition, targets, now, unwanted_only=True) if rag.jobs is not None else (
        ingest.DeleteReport())
