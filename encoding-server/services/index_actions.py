"""What the indexer does for each event of the index-events queue. The
deletions are in index_deletes, the look at everything in index_reindex.

Every action may run twice, late, or beside another one, and one that was cut
short is completed by running it again. The record in DynamoDB decides: an
event only says where to look, and an item without a record is a deleted one.
A read that fails raises, so that the event is tried again; it is never taken
for "deleted".
"""
import logging
import time
from dataclasses import replace
from typing import Callable

from encoding_library.core.pipeline.ingest import DocumentTooLarge, OlderUnknown
from encoding_library.core.rag import Rag

from services import index_customers, index_deletes, index_rag, index_reindex
from services.index_codes import code_of
from services.index_events import (
    DELETE, DELETE_CUSTOMER, DELETE_VECTORS, FIRST_PASS, KINDS, QUEUE_MISSING, REINDEX, SECOND_PASS, UPSERT, IndexEvent,
)

logger = logging.getLogger(__name__)

# Sends the indexer another event, now or after so many seconds, in the customer's message group or a `group` of its own.
Send = Callable[..., None]


def upsert(rag: Rag, event: IndexEvent, send: Send, deadline: float) -> None:
    """The item as it is now: its words at once, its vectors at once or queued."""
    doc = rag.records.load(event.customer_id, event.kind, event.item_key, parent=event.parent_key)
    if doc is None:
        # Deleted, or not under the parent the event names.
        index_deletes.remove_item(rag, event)
        return
    try:
        try:
            target = index_customers.target(event.customer_id)
        except index_customers.TargetUnreadable as unreadable:
            if event.again and not unreadable.for_good:
                # The event comes again and then knows which model it is and whether the customer has decided. A guess
                # could queue what they have not said yes to, so only the words are written until then.
                if rag.text.version(doc.partition, doc.kind, doc.key) != doc.version:
                    rag.ingest(doc, saved_at=event.occurred_at.timestamp())
                raise
            target = index_customers.without_key(unreadable)
        # Asked again once vectors are stored: the customer may have chosen another model meanwhile.
        rag.ingest(doc, target=target, targets=index_customers.target, saved_at=event.occurred_at.timestamp(),
                   looked_at=event.again)
    except DocumentTooLarge as e:
        # No other try would end differently, and the item's earlier version is still found.
        logger.warning("index_item_refused code=%s", e.code)
    except OlderUnknown as unknown:
        # Its words are written. The store says it another time, unless what connects to it is broken for good.
        if not index_customers.is_broken(unknown.__cause__):
            raise unknown.__cause__ from None
        logger.warning("index_item_left_as_it_is code=%s", code_of(unknown.__cause__))


def queue_missing(rag: Rag, event: IndexEvent, send: Send, deadline: float) -> None:
    """Queues the items without vectors, after the customer's key, model,
    cluster or consent changed. Each kind has a second look, for when no save
    can still run that began before the change."""
    if event.after is None and event.run == FIRST_PASS:
        # What failed on the key before is tried again now, not after the wait it earned.
        rag.pending.hold(event.customer_id, None)
    target = index_customers.target(event.customer_id)
    if target is None:
        return
    # A model the registry does not have yet raises: the event waits for it, before there are five of them.
    rag.spec(target.model_id)
    if event.kind is None:
        for kind in KINDS:
            send(replace(event, kind=kind))
        return
    after = event.after
    while True:
        after = rag.queue_missing(event.customer_id, event.kind, target, after=after).next
        if after is None or time.time() > deadline - index_deletes.PAGE_SECONDS:
            break
    if after is not None:
        send(replace(event, after=after))
    # Last, so that a try that fails sends none.
    if event.after is None and event.run == FIRST_PASS:
        send(replace(event, run=SECOND_PASS), index_deletes.SECOND_PASS_SECONDS)


ACTIONS = {
    UPSERT: upsert,
    DELETE: index_deletes.delete,
    DELETE_VECTORS: index_deletes.delete_vectors,
    DELETE_CUSTOMER: index_deletes.delete_customer,
    QUEUE_MISSING: queue_missing,
    REINDEX: index_reindex.reindex,
}


def act(event: IndexEvent, send: Send, deadline: float) -> None:
    """What is asked of a vendor or a cluster ends by `deadline`, in epoch
    seconds. A long list ends before that, and an event of its own goes on
    with the rest."""
    rag = index_rag.index()
    with rag.until(deadline):
        ACTIONS[event.event](rag, event, send, deadline)
