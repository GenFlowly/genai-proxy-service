"""The indexer's `reindex`: every item a customer has now is looked at again,
as if each had just been saved; or those of one kind, or of one conversation.

It writes nothing itself. It sends an `upsert` for each record: what is as it
was costs no embedding, what has no words or no vectors gets them, and what was
given up is tried again. After a move to another model family the older items
keep the vectors they have until the customer decides, also when the move comes
while the upserts are still being worked off. No wait of the customer ends by it, and an item
without a record is not found by it.

A `delete-vectors` sends the upserts of what is newer than itself in the same
way (index_deletes.delete_vectors).

The upserts are spread over time, and those of all customers have one message
group together. So SQS hands out everybody's saves before them, however many
customers are reindexed. A run that sends them twice does no harm.
"""
import json
import time
from dataclasses import replace
from datetime import datetime, timedelta, timezone
from typing import Iterator, Optional

from encoding_library.core.rag import Rag

from services.index_events import CONVERSATION, KINDS, UPSERT, BadEvent, IndexEvent

GROUP = "reindex"
# A small part of what the indexer's runs take together.
ITEMS_PER_SECOND = 3
# The longest SQS holds a message back.
PAGE_SECONDS = 15 * 60
# How long after the deadline a page is still sent. What a run keeps free after it is for storing vectors, and a reindex
# stores none.
SEND_SECONDS = 60.0

# An item's kind, the conversation it lies under or "", and its key: a list goes on after one.
Place = tuple[str, str, str]


class ListTooLong(RuntimeError):
    """The time was over before one item could be sent: no try would get further."""
    code = "reindex_list_too_long"


def _place(after: str) -> Place:
    try:
        kind, parent, key = json.loads(after)
    except (TypeError, ValueError):
        kind = parent = key = None
    if kind not in KINDS or not isinstance(parent, str) or not isinstance(key, str) or bool(parent) != (kind == CONVERSATION):
        raise BadEvent("bad_after")
    return kind, parent, key


def _places(rag: Rag, event: IndexEvent) -> Iterator[tuple[Place, Optional[str]]]:
    """The customer's items in the order they are sent, those after the event's place, each with its created_at."""
    kinds = KINDS if event.kind is None else (event.kind,)
    after = _place(event.after) if event.after is not None else None
    if after is not None:
        kinds = kinds[kinds.index(after[0]):] if after[0] in kinds else ()
    for kind in kinds:
        following = after if after is not None and after[0] == kind else None
        if kind == CONVERSATION:
            # In this order already, and too many to be read for each page: there is no reading before the place.
            docs = rag.records.iter_docs(event.customer_id, kind,
                                         from_conversation=following[1] if following else event.parent_key)
            places = (((kind, doc.parent, doc.key), doc.created_at) for doc in docs)
        else:
            places = iter(sorted((((kind, "", doc.key), doc.created_at) for doc in rag.records.iter_docs(event.customer_id, kind)),
                                 key=lambda found: found[0]))
        for place, created_at in places:
            if event.parent_key is not None and place[1] != event.parent_key:
                return
            if following is None or place > following:
                yield place, created_at


def _newer(created_at: Optional[str], since: datetime) -> bool:
    """An item whose time nobody can read counts as an old one."""
    try:
        return datetime.fromisoformat(created_at) > since
    except (TypeError, ValueError):
        return False


def _page(rag: Rag, event: IndexEvent, deadline: float, since: Optional[datetime]) -> tuple[list[Place], Optional[Place]]:
    """The items of a page, and the last place it looked at when there may be
    more. All of them before the first one is sent: a read that fails sends
    nothing. After the deadline no other kind or conversation is taken; of one
    that is, all that was read is, or a long one would be read again for a few
    items at a time."""
    page: list[Place] = []
    last: Optional[Place] = None
    for place, created_at in _places(rag, event):
        if len(page) == ITEMS_PER_SECOND * PAGE_SECONDS or last and place[:2] != last[:2] and time.time() > deadline:
            return page, last
        last = place
        if since is None or _newer(created_at, since):
            page.append(place)
    return page, None


def reindex(rag: Rag, event: IndexEvent, send, deadline: float, *, since: Optional[datetime] = None) -> None:
    """Sends the upserts of a page, and the event of the next one. With
    `since`, only those of what was created after it."""
    page, last = _page(rag, event, deadline, since)
    # A conversation that a deletion found still there goes with its customer's saves.
    group = GROUP if event.parent_key is None else None
    now = datetime.now(timezone.utc)
    sent = 0
    for kind, parent, key in page:
        if time.time() > deadline + SEND_SECONDS:
            break
        delay = sent // ITEMS_PER_SECOND
        # Its time is when it is due: how late its words are counts from there.
        send(IndexEvent(UPSERT, event.customer_id, now + timedelta(seconds=delay), kind, key, parent or None, again=True), delay,
             group=group)
        sent += 1
    if page and not sent:
        raise ListTooLong(ListTooLong.code)
    if sent < len(page):
        last = page[sent - 1]
    if last is not None:
        send(replace(event, after=json.dumps(last, ensure_ascii=False)), sent // ITEMS_PER_SECOND, group=group)
