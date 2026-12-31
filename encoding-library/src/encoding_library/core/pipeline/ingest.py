"""The save of an item, and its removal.

An item is findable by its words the moment `ingest` returns: its chunks go
into the text index first, then it is queued, and its vectors are made now
(sync) or by a worker (batch). An embedding problem never fails an ingest and
never loses the item: it waits in the queue. Nor does the vector store, once
the item is queued: when it is away the partition is on hold, and nothing is
bought for it until that is over. The text index or the queue that is away
raises, and the same call made again completes what it left.

A save made again buys nothing: when the vector store holds the vectors of
these very chunks, nothing is queued.

A save can come late or twice, and beside a deletion. With a record store the
item is asked for before its text is written, and again after its queue row:
whatever a deletion that ran in between has missed, the save takes back. That
holds when the host removes the record before it calls `delete`.
"""
import logging
import time
from dataclasses import dataclass, replace
from typing import TYPE_CHECKING, Any, Callable, Optional, Sequence

from encoding_library.core import metrics
from encoding_library.core.config import MODE_BATCH, MODE_SYNC, MODES
from encoding_library.core.net.time_limit import LEAST_SECONDS, seconds_left
from encoding_library.core.pipeline import batch
from encoding_library.core.pipeline.stores import Hold, PendingItem
from encoding_library.core.registry import ChunkParams, ModelSpec, UnknownModel
from encoding_library.core.types import WORDS_ONLY, ChunkRef, Doc, EmbedTarget, StoredChunk

if TYPE_CHECKING:
    from encoding_library.core.rag import Rag

logger = logging.getLogger(__name__)

# Why a synchronous save bought nothing.
ON_HOLD = "on_hold"
# The items a deletion by parent takes at a time.
DELETE_PAGE = 500


@dataclass(frozen=True)
class DeleteReport:
    """What a removal took out: chunks of the text index, rows of the vector
    index (every model's) and queue rows, and the batch jobs it found. Of
    `undiscarded` ones the vendor may still hold some text: there was no key to
    delete it with, it refused, or it is still stopping the job. They are not
    forgotten: `Rag.end_jobs`, or a poll, asks for them again.

    `no_key`: of these, the ones it is certain that no given target can
    delete: none is of the job's vendor, or the vendor has said of each, for
    an hour, that its account does not have the job. To ask again with the
    same targets is of no use; the vendor's own time limit applies."""
    text: int = 0
    vectors: int = 0
    pending: int = 0
    jobs: int = 0
    undiscarded: int = 0
    no_key: int = 0


@dataclass(frozen=True)
class IngestReport:
    """`chunks` went into the text index. `embedded`: their vectors were
    written in this call. `queued`: a row waits for a worker. `superseded`:
    the text index holds a later version, or what another save of this one has
    written since: its vectors are made, not these. `deleted`: the document
    had no text, or the item is gone, and nothing of it is left.
    `not_allowed`: the item may not be embedded; it is found by its words only.
    `unchanged`: its vectors were there, made from these very chunks.
    `older`: nobody saved the item, and its vectors of another space stay as
    they are. A document marked WORDS_ONLY has `chunks` alone."""
    chunks: int = 0
    embedded: bool = False
    queued: bool = False
    superseded: bool = False
    deleted: bool = False
    not_allowed: bool = False
    unchanged: bool = False
    older: bool = False


@dataclass(frozen=True)
class MissingReport:
    """One page of a kind's items: `looked` at, of them `present` with vectors
    of the model, or marked WORDS_ONLY, and `queued` now or already waiting. `next` is where the next
    page starts, None after the last. `not_allowed`: nothing was looked at,
    the items may not be embedded."""
    looked: int = 0
    present: int = 0
    queued: int = 0
    next: Optional[str] = None
    not_allowed: bool = False


class DocumentTooLarge(ValueError):
    """The document is over `RagConfig.max_document_chars`; the message is the
    code. Nothing was changed: an earlier version of the item is still found."""
    code = "document_too_large"

    def __init__(self):
        super().__init__(self.code)


class OlderUnknown(RuntimeError):
    """The vector store could not say whether an item has older vectors; its
    error is the cause. The item's words are written."""


class PermissionUnknown(RuntimeError):
    """Whether the items may be embedded could not be read; the message is a code."""


def ingest(rag: "Rag", doc: Doc, *, target: Optional[EmbedTarget] = None, mode: Optional[str] = None,
           targets: Optional[batch.TargetResolver] = None, saved_at: Optional[float] = None,
           looked_at: bool = False, now: Optional[float] = None) -> IngestReport:
    """Indexes the document's text and arranges its vectors. Vectors need a
    vector index, a pending store and the partition's target; without one of
    them the item is found by its words only. A model the registry does not
    have costs no words either: the item is cut as for no model, and waits
    with its partition until the model is known.

    `targets` is asked once the vectors are stored: an item whose partition
    has changed its model since `target` was read is queued for the new one.
    Without it nothing of an earlier text is deleted in the other models.

    `looked_at`: the host goes through its items, and nobody has saved this
    one now. With the target's `older_stay` one that has vectors of another
    space alone gets no others: the partition has still to say whether its
    older items get them. OlderUnknown when its vectors
    cannot be asked for: the host calls this again."""
    rag.kind(doc.kind)
    if mode is not None and mode not in MODES:
        raise ValueError(f"mode is one of {', '.join(MODES)}")
    if len(doc.text or "") > rag.config.max_document_chars:
        metrics.count(metrics.ADAPTER_ERRORS, adapter=batch.ADAPTER, operation="ingest", code=DocumentTooLarge.code)
        raise DocumentTooLarge()
    if not _recorded(rag, doc):
        # Gone, or not under the parent that `doc` names: what is there under another one stays.
        rag.remove_leftovers(doc.partition, doc.kind, key=doc.key, parent=doc.parent, target=target, targets=targets,
                             now=now)
        return IngestReport(deleted=True)
    clock = time.time() if now is None else now
    spec, params = None, ChunkParams()
    if target is not None:
        try:
            spec = rag.spec(target.model_id)
            params = spec.chunk_params
        except UnknownModel:
            logger.warning("An item's model is not known: code=%s", batch.MODEL_UNKNOWN)
            metrics.count(metrics.ADAPTER_ERRORS, adapter=batch.ADAPTER, operation="ingest", code=batch.MODEL_UNKNOWN)
    chunks = rag.chunk(doc.text, params) if doc.text and doc.text.strip() else []
    if not chunks:
        held = rag.text.version(doc.partition, doc.kind, doc.key)
        if held is not None and held > doc.version:
            return IngestReport(superseded=True)
        return _removed(rag, doc)

    words_only = bool(doc.meta.get(WORDS_ONLY))
    embeds = rag.vectors is not None and rag.pending is not None and target is not None and not words_only
    earlier = words_only and rag.text.version(doc.partition, doc.kind, doc.key) is not None
    # A version that was saved before may have its vectors already.
    again = embeds and spec is not None and rag.text.version(doc.partition, doc.kind, doc.key) == doc.version
    rag.text.put(doc, chunks)
    mode = (mode or rag.mode_for(doc.kind)) if embeds else None
    # The stored chunks are also what a synchronous embed writes beside its vectors.
    stored = rag.text.chunks(doc.partition, doc.kind, doc.key) if mode == MODE_SYNC or again else None
    held = stored[0].version if stored else rag.text.version(doc.partition, doc.kind, doc.key)
    if held != doc.version:
        return IngestReport(superseded=True)
    metrics.count(metrics.CHUNKS_WRITTEN, len(chunks), store=batch.STORE_TEXT, kind=doc.kind)
    if saved_at is not None:
        metrics.observe(metrics.TEXT_INDEX_LAG, max(0.0, clock - saved_at), kind=doc.kind)
    if earlier:
        _without_vectors(rag, doc)
    if not embeds:
        return IngestReport(chunks=len(chunks)) if _recorded(rag, doc) else _removed(rag, doc)

    allowed = batch.may_embed(rag, doc.partition, doc.kind)
    if allowed is False:
        return _not_allowed(rag, doc, len(chunks))
    hold = batch.hold_of(rag, doc.partition) if mode == MODE_SYNC or again else None
    if again and allowed:
        there, hold = _is_embedded(rag, spec, stored, hold, clock)
        if there:
            return IngestReport(chunks=len(chunks), unchanged=True) if _recorded(rag, doc) else _removed(rag, doc)
    if looked_at and target.older_stay and _is_older(rag, doc, spec):
        return IngestReport(chunks=len(chunks), older=True) if _recorded(rag, doc) else _removed(rag, doc)
    row = PendingItem(doc.partition, doc.kind, doc.key, doc.version, mode, queued_at=0.0 if now is None else now)
    # Queued before it is embedded: a save cut short in the vendor's call is taken up by the worker.
    if not batch.queue_item(rag, row):
        return IngestReport(deleted=True)
    if not _recorded(rag, doc):
        return _removed(rag, doc)
    if mode == MODE_SYNC:
        # Asked again now that the row is there: who withdraws the permission from here on takes the row away with the
        # vectors, and without it none are stored.
        allowed = allowed and batch.may_embed(rag, doc.partition, doc.kind)
        if allowed is False:
            return _not_allowed(rag, doc, len(chunks))
    if spec is None:
        batch.await_model(rag, doc.partition, clock)
    if mode == MODE_BATCH or not allowed or spec is None or hold is not None and not _may_buy(rag, doc, spec, hold, clock):
        return IngestReport(chunks=len(chunks), queued=True)
    begun = batch.begin(rag, row, clock)
    if begun is None:
        # A save of it before this one, or a worker, has begun it: it waits for what that leaves.
        return IngestReport(chunks=len(chunks), queued=True)
    try:
        model = batch.resolve_model(rag, target)
        embedded = batch.embed_items(rag, doc.partition, model, [(row, stored)], clock)
    except Exception as e:
        embedded = batch.Embedded((), e)
    if embedded.error is not None:
        return _left_queued(rag, row, begun, embedded, len(chunks), clock)
    try:
        kept = batch.store_item(rag, row, model.spec, stored, embedded.vectors[0], clock)
    except Exception as e:
        if batch.own_failure(e):
            return _left_queued(rag, row, begun, batch.Embedded((), e), len(chunks), clock)
        batch.give_back(rag, row, begun)
        if not _is_queued(rag, row):
            raise
        _count_waiting(batch.error_code(e))
        _hold_back(rag, doc.partition, hold, e, clock, paid=True)
        return IngestReport(chunks=len(chunks), queued=True)
    if not kept:
        # What the text index holds now waits in the same row.
        batch.give_back(rag, row, begun)
        return IngestReport(chunks=len(chunks), superseded=True)
    if hold is not None:
        _let_go(rag, doc.partition)
    batch.drop_outdated(rag, targets, model.spec, [(row, stored, ())])
    if targets is not None and batch.has_left(rag, targets, doc.partition, model.spec):
        batch.queue_item(rag, row)
        return IngestReport(chunks=len(chunks), queued=True)
    return IngestReport(chunks=len(chunks), embedded=True)


def _recorded(rag: "Rag", doc: Doc) -> bool:
    """Whether the item's record is there, as far as anyone can tell. A store that fails raises."""
    return rag.records is None or rag.records.exists(doc.partition, doc.kind, doc.key, parent=doc.parent)


def _without_vectors(rag: "Rag", doc: Doc) -> None:
    """Takes an item marked WORDS_ONLY out of the queue and the vector index, where an earlier version may be."""
    if rag.pending is not None:
        rag.pending.cancel(doc.partition, doc.kind, doc.key)
    if rag.vectors is not None:
        rag.vectors.delete(doc.partition, doc.kind, keys=[doc.key])


def _is_queued(rag: "Rag", row: PendingItem) -> bool:
    """Whether a worker comes back to the item: its row is there, or a later version's."""
    try:
        waiting = rag.pending.get(row.partition, row.kind, row.key)
    except Exception:
        return False
    return waiting is not None and waiting.version >= row.version


def _count_waiting(code: str) -> None:
    """A synchronous save that has succeeded, and whose item waits for its vector store or its partition's hold."""
    logger.info("An item is not embedded on save and stays queued: code=%s", code)
    metrics.count(metrics.ADAPTER_ERRORS, adapter=batch.ADAPTER, operation="ingest", code=code)


def _hold_back(rag: "Rag", partition: str, before: Optional[Hold], error: BaseException, now: float, *,
               paid: bool = False) -> Optional[Hold]:
    """The partition's hold after its vector store failed. What the host's own
    time limit cut short, before anything was paid for, is no failure."""
    if not paid and seconds_left() < LEAST_SECONDS:
        return before
    try:
        return batch.hold_back(rag, partition, before, batch.error_code(error), now, paid=paid)
    except Exception as e:
        logger.warning("A partition could not be put on hold: code=%s", batch.error_code(e))
        return before


def _let_go(rag: "Rag", partition: str) -> None:
    try:
        rag.pending.hold(partition, None)
    except Exception as e:
        logger.warning("A partition's hold could not be ended: code=%s", batch.error_code(e))


def _is_embedded(rag: "Rag", spec: ModelSpec, stored: Sequence[StoredChunk], hold: Optional[Hold],
                 now: float) -> tuple[bool, Optional[Hold]]:
    """Whether the item's vectors are there, and the partition's hold from now
    on. A vector store that is away is not asked again while that holds the
    partition; an item it cannot tell of is embedded."""
    if hold is not None and hold.until > now and batch.by_a_store(hold):
        return False, hold
    try:
        return batch.is_embedded(rag, spec, stored), hold
    except Exception as e:
        code = batch.error_code(e)
        logger.warning("Whether an item is embedded could not be read: code=%s", code)
        metrics.count(metrics.ADAPTER_ERRORS, adapter=batch.ADAPTER, operation="is_embedded", code=code)
        return False, _hold_back(rag, stored[0].ref.partition, hold, e, now)


def _is_older(rag: "Rag", doc: Doc, spec: Optional[ModelSpec]) -> bool:
    """Whether the item, as it is now, has vectors, none of them in the model's space. Raises OlderUnknown when that
    cannot be read: either answer would be a guess. A model the registry does not have shares its space with none. Vectors of an
    earlier text are none: they answer for what the item no longer says. An item that only the store's listing names
    has vectors no model is asked for, such as those in a layout the store has left: which text they are of is not
    recorded."""
    try:
        if spec is not None and doc.key in _held(rag, doc.partition, spec, doc.kind, [doc.key]):
            return False
        outdated = False
        for model_id in rag.vectors.models(doc.partition, kinds=[doc.kind], besides=[spec] if spec is not None else ()):
            try:
                other = rag.spec(model_id)
            except UnknownModel:
                return True
            versions = rag.vectors.versions(doc.partition, other, doc.kind, [doc.key])
            if doc.key in versions:
                if versions[doc.key] in (None, doc.version):
                    return True
                outdated = True
        return not outdated and doc.key in rag.vectors.keys(doc.partition, doc.kind, parent=doc.parent or None)
    except Exception as e:
        code = batch.error_code(e)
        logger.warning("Whether an item has older vectors could not be read: code=%s", code)
        metrics.count(metrics.ADAPTER_ERRORS, adapter=batch.ADAPTER, operation="is_older", code=code)
        raise OlderUnknown(code) from e


def _may_buy(rag: "Rag", doc: Doc, spec: ModelSpec, hold: Hold, now: float) -> bool:
    """Whether an item of a partition that has a hold is embedded in its save:
    when that is over, and the vector store is ready."""
    if hold.until > now:
        _count_waiting(ON_HOLD)
        return False
    try:
        rag.vectors.ready(doc.partition, spec)
    except Exception as e:
        _count_waiting(batch.error_code(e))
        _hold_back(rag, doc.partition, hold, e, now)
        return False
    return True


def _not_allowed(rag: "Rag", doc: Doc, chunks: int) -> IngestReport:
    rag.pending.cancel(doc.partition, doc.kind, doc.key)
    batch.count_not_allowed(doc.kind)
    return IngestReport(chunks=chunks, not_allowed=True) if _recorded(rag, doc) else _removed(rag, doc)


def _removed(rag: "Rag", doc: Doc) -> IngestReport:
    delete(rag, doc.partition, doc.kind, doc.key)
    return IngestReport(deleted=True)


def _left_queued(rag: "Rag", row: PendingItem, begun: PendingItem, embedded: batch.Embedded, chunks: int,
                 now: float) -> IngestReport:
    """Whatever the vendor call raised, the item waits for the synchronous
    worker; a failure of its own is its first attempt."""
    code = batch.error_code(embedded.error)
    logger.warning("An item could not be embedded on save and stays queued: code=%s", code)
    if batch.own_failure(embedded.error):
        batch.charge(rag, row, code, now, begun=begun)
    elif embedded.lost:
        batch.charge(rag, row, batch.CUT_SHORT, now, begun=begun)
    else:
        batch.give_back(rag, row, begun)
    return IngestReport(chunks=chunks, queued=True)


def delete(rag: "Rag", partition: str, kind: str, key: str) -> DeleteReport:
    """Removes an item from the queue, the text index and every model's
    vectors. Results of a job in flight for it are dropped when they arrive:
    no pending row matches them."""
    rag.kind(kind)
    return _delete_items(rag, partition, kind, [key])


def _delete_items(rag: "Rag", partition: str, kind: str, keys: Sequence[str]) -> DeleteReport:
    text = pending = 0
    for key in keys:
        # The text goes before the queue: who queues the item too late for this call finds no text and closes its row.
        text += rag.text.remove(partition, kind, key)
        rag.progress.forget(partition, kind, key)
        pending += bool(rag.pending.cancel(partition, kind, key)) if rag.pending is not None else 0
    vectors = rag.vectors.delete(partition, kind, keys=keys) if keys and rag.vectors is not None else 0
    metrics.count(metrics.CHUNKS_DELETED, text, store=batch.STORE_TEXT, kind=kind)
    metrics.count(metrics.CHUNKS_DELETED, vectors, store=batch.STORE_VECTORS, kind=kind)
    return DeleteReport(text=text, vectors=vectors, pending=pending)


def delete_parent(rag: "Rag", partition: str, kind: str, parent: str) -> DeleteReport:
    """Removes every item of a kind that lies under `parent` (Doc.parent), as
    `delete` removes one: the items the text index holds, then those only the
    vector store still has, where that records the parent. A store that is
    away raises, and the same call made again completes what this one left."""
    rag.kind(kind)
    if not parent:
        raise ValueError("a parent is required")
    reports, after = [], None
    while True:
        page = [key for key, _ in rag.text.items(partition, kind, parent=parent, after=after, limit=DELETE_PAGE)]
        reports.append(_delete_items(rag, partition, kind, page))
        if len(page) < DELETE_PAGE:
            break
        after = page[-1]
    if rag.vectors is not None:
        # An item that has a text by now was saved again, or lies under another parent.
        alone = [key for key in rag.vectors.keys(partition, kind, parent=parent)
                 if rag.text.version(partition, kind, key) is None]
        for start in range(0, len(alone), DELETE_PAGE):
            vectors = rag.vectors.delete(partition, kind, keys=alone[start:start + DELETE_PAGE])
            metrics.count(metrics.CHUNKS_DELETED, vectors, store=batch.STORE_VECTORS, kind=kind)
            reports.append(DeleteReport(vectors=vectors))
    return DeleteReport(text=sum(r.text for r in reports), vectors=sum(r.vectors for r in reports),
                        pending=sum(r.pending for r in reports))


def delete_vectors(rag: "Rag", partition: str, kind: str) -> DeleteReport:
    """Removes a partition's vectors of a kind, every model's, and its queue
    rows, parked ones too; the text index keeps the items. The results of a
    job in flight for them are dropped: no row waits for them."""
    rag.kind(kind)
    rag.progress.forget(partition, kind)
    pending = rag.pending.cancel_partition(partition, kind) if rag.pending is not None else 0
    vectors = rag.vectors.delete(partition, kind) if rag.vectors is not None else 0
    metrics.count(metrics.CHUNKS_DELETED, vectors, store=batch.STORE_VECTORS, kind=kind)
    return DeleteReport(vectors=vectors, pending=pending)


def _held(rag: "Rag", partition: str, spec: ModelSpec, kind: str, keys: Sequence[str]) -> dict[str, Optional[int]]:
    """The version of each item's vectors in the model, or in another one of
    its space, the newest of them. None where a store records none."""
    held = dict(rag.vectors.versions(partition, spec, kind, keys))
    others = rag.vectors.models(partition, kinds=[kind], besides=[spec]) if spec.family is not None else ()
    for model_id in others:
        try:
            other = rag.spec(model_id)
        except UnknownModel:
            continue
        if other.space != spec.space:
            continue
        for key, version in rag.vectors.versions(partition, other, kind, keys).items():
            if key not in held or None not in (held[key], version) and held[key] < version:
                held[key] = version
    return held


def queue_missing(rag: "Rag", partition: str, kind: str, target: EmbedTarget, *, after: Optional[str] = None,
                  limit: int = 500, mode: Optional[str] = None, now: Optional[float] = None) -> MissingReport:
    """Queues, of one page of the text index's items of a kind, those without
    vectors of the target's model, or with vectors of an earlier version where
    the store records one. Vectors of another model of the same space count as
    its own: a question finds them, so they are not bought again. Nothing is
    sent: the workers embed what is queued, from the chunks the text index
    holds. Safe to repeat: an item that waits already is not queued twice, and
    a parked one starts afresh.

    An error of the permission is raised: nothing was queued on a guess.
    With the target's `older_stay` nothing is queued either."""
    if limit < 1:
        raise ValueError("limit is at least 1")
    mode = mode or rag.mode_for(kind)
    if mode not in MODES:
        raise ValueError(f"mode is one of {', '.join(MODES)}")
    if rag.vectors is None or rag.pending is None:
        raise ValueError("queueing needs a vector index and a pending store")
    spec = rag.spec(target.model_id)
    allowed = batch.may_embed(rag, partition, kind)
    if allowed is None:
        raise PermissionUnknown(batch.CONSENT_UNKNOWN)
    if not allowed or target.older_stay:
        return MissingReport(not_allowed=True)
    items = rag.text.items(partition, kind, after=after, limit=limit)
    # The text index is asked again at the end, once for the page: see `batch.queue_item`.
    held = _held(rag, partition, spec, kind, [key for key, _ in items]) if items else {}
    missing = {key: version for key, version in items
               if key not in held or held[key] is not None and held[key] < version}
    for chunk in rag.text.get([ChunkRef(partition, kind, key, 0) for key in missing]) if missing else ():
        if chunk.meta.get(WORDS_ONLY):
            del missing[chunk.ref.key]
    for key, version in missing.items():
        rag.pending.upsert(PendingItem(partition, kind, key, version, mode, queued_at=0.0 if now is None else now))
    if missing:
        there = {key for key, _ in rag.text.items(partition, kind, after=after, limit=limit)}
        for key in [key for key in missing if key not in there]:
            # A page that starts at the same key can hold fewer of these items when others were added before them.
            if rag.text.version(partition, kind, key) is None:
                batch.close_without_text(rag, PendingItem(partition, kind, key, missing[key], mode))
    return MissingReport(looked=len(items), present=len(items) - len(missing), queued=len(missing),
                         next=items[-1][0] if len(items) == limit else None)


def delete_partition(rag: "Rag", partition: str, *, targets: Sequence[EmbedTarget] = (),
                     now: Optional[float] = None) -> DeleteReport:
    """Removes everything of a partition, what was saved again since the
    host's decision too: whoever comes back to it later calls
    `leftovers.remove_leftovers` and `leftovers.end_jobs`. Its batch jobs are
    stopped and, with the partition's `targets`, deleted at their vendors. A store
    that is away does not keep the others from being cleared: its error is
    raised at the end."""
    failed: list[Exception] = []

    def cleared(store: str, step: Callable, *args) -> Any:
        try:
            return step(*args)
        except Exception as e:
            logger.warning("A store could not be cleared of a deleted partition: store=%s code=%s", store,
                           batch.error_code(e))
            failed.append(e)
            return None

    # The text goes before the queue, as in `delete`.
    text = cleared(batch.STORE_TEXT, rag.text.remove_partition, partition) or 0
    rag.progress.forget(partition)
    pending = cleared("pending", rag.pending.cancel_partition, partition) or 0 if rag.pending is not None else 0
    vectors = cleared(batch.STORE_VECTORS, rag.vectors.delete, partition) or 0 if rag.vectors is not None else 0
    metrics.count(metrics.CHUNKS_DELETED, text, store=batch.STORE_TEXT)
    metrics.count(metrics.CHUNKS_DELETED, vectors, store=batch.STORE_VECTORS)
    ended = DeleteReport()
    if rag.jobs is not None:
        ended = cleared("jobs", end_jobs, rag, partition, targets, now) or ended
    if failed:
        raise failed[0]
    return replace(ended, text=text, vectors=vectors, pending=pending)


def end_jobs(rag: "Rag", partition: str, targets: Sequence[EmbedTarget], now: Optional[float] = None, *,
             unwanted_only: bool = False) -> DeleteReport:
    """`batch.end_jobs`, as a report."""
    jobs, left = batch.end_jobs(rag, partition, targets, time.time() if now is None else now, unwanted_only=unwanted_only)
    return DeleteReport(jobs=jobs, undiscarded=sum(left.values()), no_key=left[batch.KEY_MISSING])
