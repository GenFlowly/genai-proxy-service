"""The indexer's deletions. Each has two passes.

The first one removes what there is. A Lambda that was writing the item at that
moment takes back what it wrote; one that is killed just then leaves it. So the
indexer sends itself the event again, for when no Lambda of that time can still
run, and the second pass removes what is left of items that have no record any
more. It is not the deletion once more: that would also take what the customer
saved or restored in between.

An event can also come late itself, after a try that failed or from the dead
letter queue. Deleting an item or a conversation therefore asks for the records
in both passes.
"""
import logging
import time
from dataclasses import replace
from datetime import datetime, timezone
from typing import Optional

from encoding_library.core.pipeline.batch import KEY_MISSING
from encoding_library.core.rag import Rag
from encoding_library.observability import count

from services import index_copy, index_customers, index_progress, index_reindex
from services.index_customers import CustomersOwnFailure
from services.index_events import FIRST_PASS, REINDEX, SECOND_PASS, IndexEvent
from services.index_progress import DELETION, JOBS

logger = logging.getLogger(__name__)

# The longest a Lambda runs, and the longest SQS holds a message back.
SECOND_PASS_SECONDS = 15 * 60
# Items a page looks at.
PAGE = 100
# With less time before the deadline no page of a long list is begun: the deadline cuts it, and it would begin again
# from its start.
PAGE_SECONDS = 30.0
# Events of the second pass that have not ended their part by then are in the dead letter queue, or gone from it, or still
# ask a vendor, which they may do twice. The same deletion sent again sends them again. The proxy does that once a day,
# give or take its own delays.
SENT_AGAIN_SECONDS = 12 * 3600.0
# How long a deletion goes on by itself to ask a vendor that still holds something. Most have let go within the hour. Then
# the `poll` Lambda asks, less and less often, and every sending of the deletion does.
JOBS_SECONDS = 24 * 3600.0


class DeletionOpen(CustomersOwnFailure):
    """The first pass of the customer's deletion has not ended yet. Why is said by its own event, and counted there."""


class ItemsLeft(RuntimeError):
    """Vectors that name no conversation: nobody can say whether their exchange is gone."""
    code = "items_without_parent"


def remove_item(rag: Rag, event: IndexEvent) -> None:
    """The event's item, when it has no record.

    An exchange with words is looked for under the conversation they were
    stored with. Of one without, only vectors stored under the event's
    conversation are taken: an event that names a wrong one would find no
    record there and take what the first save has written meanwhile."""
    customer_id, kind, key, parent = event.customer_id, event.kind, event.item_key, event.parent_key
    if parent is not None and rag.text.version(customer_id, kind, key) is None \
            and key not in rag.vectors.keys(customer_id, kind, parent=parent):
        return
    rag.remove_leftovers(customer_id, kind, key=key, parent=parent, target=index_customers.target_to_save(customer_id),
                         targets=index_customers.target)


def _again_later(event: IndexEvent, send, **change) -> None:
    send(replace(event, run=SECOND_PASS, **change), SECOND_PASS_SECONDS)


def _remove_leftovers(rag: Rag, event: IndexEvent, send, deadline: float) -> bool:
    """Every item of the kind that is gone, or of the conversation's. True
    when this was the last page and none left anything; the rest of a list the
    deadline cuts goes into an event of its own."""
    target, after, unknown = index_customers.target_to_save(event.customer_id), event.after, 0
    while True:
        page = rag.remove_leftovers(event.customer_id, event.kind, parent=event.parent_key, target=target,
                                    targets=index_customers.target, after=after, limit=PAGE)
        after = page.next
        unknown += page.unknown
        if after is None or time.time() > deadline - PAGE_SECONDS:
            break
    if after is not None:
        send(replace(event, after=after, left=event.left or unknown > 0))
    if unknown:
        # Tried again, this event sends the pages after it again, and once nothing is left they end the list.
        raise ItemsLeft(ItemsLeft.code)
    return after is None and not event.left


def _delete_conversation(rag: Rag, event: IndexEvent, send) -> None:
    """Every exchange of a conversation that is gone. One that is there was
    restored: before a late event came, while this deletes, or after an
    earlier try took its words and was cut short. It is indexed again, and the
    second pass takes what is gone of it."""
    there = rag.records.has_conversation(event.customer_id, event.parent_key)
    if not there:
        rag.delete_parent(event.customer_id, event.kind, event.parent_key)
        there = rag.records.has_conversation(event.customer_id, event.parent_key)
    if there:
        send(IndexEvent(REINDEX, event.customer_id, datetime.now(timezone.utc), event.kind, parent_key=event.parent_key))


def delete(rag: Rag, event: IndexEvent, send, deadline: float) -> None:
    """An item, or every exchange of a conversation."""
    if event.item_key is not None:
        remove_item(rag, event)
    elif event.run == FIRST_PASS:
        _delete_conversation(rag, event, send)
    else:
        _remove_leftovers(rag, event, send, deadline)
    if event.run == FIRST_PASS:
        _again_later(event, send)


def delete_vectors(rag: Rag, event: IndexEvent, send, deadline: float) -> None:
    """"Delete my indexed chats": the vectors go, the words stay. The second
    pass keeps them when the customer allows them by then.

    The event may come long after the customer asked. What they have saved
    since is none of what they asked to delete, so it is indexed again, as far
    as they allow it. A try that fails is made again from its beginning; only
    the next page of a long list, which has `after`, deletes nothing."""
    if event.run == FIRST_PASS:
        if event.after is None:
            rag.delete_vectors(event.customer_id, event.kind)
            _again_later(event, send)
        index_reindex.reindex(rag, event, send, deadline, since=event.occurred_at)
        return
    rag.remove_leftover_vectors(event.customer_id, event.kind, target=index_customers.target_to_save(event.customer_id))


def delete_customer(rag: Rag, event: IndexEvent, send, deadline: float) -> None:
    """The account's deletion. Each part that ends leaves the customer's row of index_progress."""
    if event.run == FIRST_PASS:
        _delete_partition(rag, event, send)
    elif event.kind is not None:
        if _remove_leftovers(rag, event, send, deadline):
            index_progress.done(event, event.kind)
    else:
        no_key = _end_jobs(rag, event)
        if index_progress.is_open(event, DELETION):
            # A job that a queued item waits for is left alone, and that pass may not have emptied the queue yet.
            raise DeletionOpen("deletion_open")
        if no_key is None:
            if time.time() - event.occurred_at.timestamp() < JOBS_SECONDS:
                _again_later(event, send)
            return
        index_progress.done(event, JOBS)
        if no_key:
            count("index_vendor_jobs_left_total", no_key, code=KEY_MISSING)
            logger.warning("index_vendor_jobs_left code=%s jobs=%d", KEY_MISSING, no_key)


def _delete_partition(rag: Rag, event: IndexEvent, send) -> None:
    kinds = rag.kinds()
    try:
        progress = index_progress.begin(event, (DELETION, JOBS, *kinds))
    except index_progress.LaterDeletion:
        return
    index_copy.end(event.customer_id)
    now = time.time()
    if progress.sent_at is None or now - progress.sent_at > SENT_AGAIN_SECONDS:
        # Before the deletion: while the customer's cluster is away that fails, and their vendor is asked all the same.
        for part in (JOBS, *kinds):
            if part in progress.open:
                _again_later(event, send, kind=None if part == JOBS else part)
        index_progress.second_pass_sent(event, now)
    if DELETION in progress.open:
        # A key that cannot be read holds up no store: the second pass asks for it again.
        targets, _ = index_customers.stored_targets(event.customer_id)
        rag.delete_partition(event.customer_id, targets=targets)
        count("rag_partition_deleted_total")
        index_progress.done(event, DELETION)


def _end_jobs(rag: Rag, event: IndexEvent) -> Optional[int]:
    """Has the vendors delete the customer's batch jobs, which hold their
    texts, each with the stored key of the job's own vendor. How many are left
    that certainly no stored key can delete: for them the vendor's own time
    limit applies. None while others are left: the vendor is stopping them, or
    has not refused the key for an hour yet, or had a failure of its own; or a
    key that is stored cannot be read, now or ever, and may be theirs."""
    targets, failure = index_customers.stored_targets(event.customer_id)
    report = rag.end_jobs(event.customer_id, targets=targets)
    if report.undiscarded > report.no_key or report.no_key and failure is not None:
        return None
    return report.no_key
