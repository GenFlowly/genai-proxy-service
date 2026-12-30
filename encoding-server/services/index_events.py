"""The messages of the index-events queue: what the proxy says happened to an
item, and what the indexer sends itself for a second run.

Ids and times only: a message never carries text, a title or a question, and
names no version, since the indexer takes the item as it finds it. Only the
proxy's identity and the roles of the indexer and the embedding worker may send to the queue
(encoding-server-cdk/lib/index-data-stack.ts); that is what makes `customerId`
trustworthy.

tests/fixtures/index_events.json holds an example of every message, for these
tests and the proxy's. A message this version does not know in full is refused
(BadEvent) and ends in the dead letter queue: a new field is a new `v`.
"""
import json
from dataclasses import dataclass
from datetime import datetime, timezone
from typing import Any, Mapping, Optional

from encoding_library.utils.platform_vector_db import CUSTOMER_ID_PATTERN

VERSION = 1

UPSERT = "upsert"
DELETE = "delete"
DELETE_VECTORS = "delete-vectors"
DELETE_CUSTOMER = "delete-customer"
QUEUE_MISSING = "queue-missing"
REINDEX = "reindex"
# Of no customer and no item: the indexer notes that it takes events and reaches the database. One of the workers sends it
# (handlers/index_workers_lambda.py), so that a deploy knows of the indexer before the proxy sends anything.
SIGN_IN = "sign-in"

CONVERSATION = "conversation"
KINDS = (CONVERSATION, "memory", "instruction", "part")

# Every deletion has a second pass (services/index_deletes.py).
FIRST_PASS, SECOND_PASS = 1, 2

# DynamoDB's own limit on a sort key.
MAX_KEY_BYTES = 1024
# A key or two, and what is written around them.
MAX_AFTER_BYTES = 2 * MAX_KEY_BYTES + 64

_ALWAYS = {"v", "event", "customerId", "occurredAt"}
# What each event may carry besides these.
_FIELDS = {
    UPSERT: {"kind", "itemKey", "parentKey"},
    # `pass`, `after` and `left` are the indexer's own: the second pass, where the next page of a long list starts, and
    # that a page before it could not tell of something whether it is gone.
    DELETE: {"kind", "itemKey", "parentKey", "pass", "after", "left"},
    DELETE_VECTORS: {"kind", "pass"},
    DELETE_CUSTOMER: {"kind", "pass", "after", "left"},
    QUEUE_MISSING: {"kind", "pass", "after"},
    REINDEX: {"kind", "parentKey", "after"},
    SIGN_IN: set(),
}


class BadEvent(ValueError):
    """A message that no retry makes readable. The error is a code, and quotes nothing of the message."""

    def __init__(self, code: str):
        super().__init__(code)
        self.code = code


@dataclass(frozen=True)
class IndexEvent:
    """`occurred_at` is in UTC. `parent_key` is an exchange's conversation. A `delete` of the kind
    conversation without `item_key` is the whole conversation's, and a
    `reindex` with a `parent_key` is one conversation's. The second
    pass of a `delete-customer` is one event for each kind, and one without a
    kind for the customer's batch jobs."""
    event: str
    customer_id: str
    occurred_at: datetime
    kind: Optional[str] = None
    item_key: Optional[str] = None
    parent_key: Optional[str] = None
    run: int = FIRST_PASS
    after: Optional[str] = None
    left: bool = False

    def body(self) -> str:
        """The message that parse() reads as this event."""
        message = {"v": VERSION, "event": self.event, "customerId": self.customer_id or None, "kind": self.kind,
                   "itemKey": self.item_key, "parentKey": self.parent_key, "after": self.after,
                   "occurredAt": self.occurred_at.isoformat()}
        if self.run != FIRST_PASS:
            message["pass"] = self.run
        if self.left:
            message["left"] = True
        return json.dumps({name: value for name, value in message.items() if value is not None})


def _key(message: Mapping[str, Any], name: str, *, required: bool, most: int = MAX_KEY_BYTES) -> Optional[str]:
    value = message.get(name)
    if value is None and not required:
        return None
    if not isinstance(value, str) or not value.strip() or not _storable(value) or len(value.encode("utf-8")) > most:
        raise BadEvent(f"bad_{name}")
    return value


def _storable(value: str) -> bool:
    """Postgres takes no NUL, and nothing takes half of a surrogate pair, which JSON can write."""
    return "\x00" not in value and not any("\ud800" <= character <= "\udfff" for character in value)


def _time(value: Any) -> datetime:
    try:
        at = datetime.fromisoformat(value)
        if at.tzinfo is not None:
            return at.astimezone(timezone.utc)
    except (TypeError, ValueError, OverflowError):
        pass
    raise BadEvent("bad_occurredAt")


def parse(body: Any) -> IndexEvent:
    """The event of a message's body; BadEvent when it is not one of this version's."""
    try:
        message = json.loads(body)
    except (TypeError, ValueError):
        raise BadEvent("not_json") from None
    if not isinstance(message, dict):
        raise BadEvent("not_json")
    if message.get("v") != VERSION or isinstance(message.get("v"), bool):
        raise BadEvent("unknown_version")
    event = message.get("event")
    if not isinstance(event, str) or event not in _FIELDS:
        raise BadEvent("unknown_event")
    if set(message) - _ALWAYS - _FIELDS[event]:
        raise BadEvent("unknown_field")

    if event == SIGN_IN:
        if "customerId" in message:
            raise BadEvent("unknown_field")
        return IndexEvent(SIGN_IN, "", _time(message.get("occurredAt")))
    customer_id = message.get("customerId")
    if not isinstance(customer_id, str) or not CUSTOMER_ID_PATTERN.fullmatch(customer_id):
        raise BadEvent("bad_customerId")
    kind = message.get("kind")
    if kind not in KINDS and not (kind is None and event in (DELETE_CUSTOMER, QUEUE_MISSING, REINDEX)):
        raise BadEvent("unknown_kind")
    run = message.get("pass", FIRST_PASS)
    if isinstance(run, bool) or run not in (FIRST_PASS, SECOND_PASS):
        raise BadEvent("bad_pass")
    if event == DELETE_CUSTOMER and run == FIRST_PASS and kind is not None:
        raise BadEvent("unknown_kind")

    in_conversation = kind == CONVERSATION and event in (UPSERT, DELETE)
    parent_key = _key(message, "parentKey", required=in_conversation)
    if parent_key is not None and kind != CONVERSATION:
        raise BadEvent("bad_parentKey")
    item_key = _key(message, "itemKey", required=event == UPSERT or event == DELETE and not in_conversation)
    after = _key(message, "after", required=False, most=MAX_AFTER_BYTES)
    if after is not None and event != REINDEX and (
            kind is None or item_key is not None or event != QUEUE_MISSING and run != SECOND_PASS):
        raise BadEvent("bad_after")
    left = message.get("left", False)
    if left is not False and (left is not True or after is None):
        raise BadEvent("bad_left")
    return IndexEvent(event, customer_id, _time(message.get("occurredAt")), kind, item_key, parent_key, run, after, left)
