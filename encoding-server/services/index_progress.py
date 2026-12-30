"""How far the deletion of a customer has come. The proxy reads it: it forgets
the customer's vendor keys and their vector database only when nothing is open
any more, since what is open needs them (UA-766).

One row for each customer, in the queue table:

  pk          deletion#<customerId>, which no customer id can be
  sk          deletion
  occurredAt  the event's, as 2026-12-27T17:00:00.000000Z. Of two deletions of
              a customer the later one counts, and has the row
  open        a string set of what is not done. DynamoDB keeps no empty set:
              a row without `open` is a deletion that is done
  sentAt      epoch seconds: when the events of the second pass were sent last
  expiresAt   epoch seconds: the table drops the row then
  queue, turn "deletion", and when the event came last, as 2026-12-27T17:00:00Z:
              the keys of queue-index, which so lists the deletions by the time
              nobody has sent them again

`open` holds DELETION, JOBS and the kinds of items, and nothing in the row
tells more of the customer than their id.
"""
import os
import time
from dataclasses import dataclass
from datetime import datetime, timezone
from typing import Any, Iterable, Optional

from botocore.exceptions import ClientError

from services.index_customers import dynamodb
from services.index_events import IndexEvent

# The first pass; and what the vendors hold. The other parts are the kinds of the second pass.
DELETION, JOBS = "deletion", "jobs"
# Longer than an event can wait in the dead letter queue and still end the deletion.
KEPT_SECONDS = 30 * 24 * 3600
_SORT_KEY = "deletion"
_QUEUE = "deletion"
# The proxy sends an open deletion again once a day.
UNATTENDED_SECONDS = 2 * 24 * 3600


class LaterDeletion(Exception):
    """A later event deletes the same customer, and takes all that this one would."""


@dataclass(frozen=True)
class Progress:
    open: frozenset[str]
    sent_at: Optional[float]


def _key(customer_id: str) -> dict:
    return {"TableName": os.environ["EMBEDDING_QUEUE_TABLE"],
            "Key": {"pk": {"S": f"deletion#{customer_id}"}, "sk": {"S": _SORT_KEY}}}


def _row(event: IndexEvent) -> dict:
    return _key(event.customer_id)


def _at(event: IndexEvent) -> str:
    return event.occurred_at.strftime("%Y-%m-%dT%H:%M:%S.%fZ")


def _turn(epoch_seconds: float) -> dict:
    return {"S": datetime.fromtimestamp(epoch_seconds, timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")}


def _stored(event: IndexEvent) -> Optional[dict]:
    return dynamodb().get_item(**_row(event), ConsistentRead=True).get("Item")


def begin(event: IndexEvent, parts: Iterable[str]) -> Progress:
    """The row of this deletion; a new one has all the parts open. Raises LaterDeletion."""
    row = _stored(event)
    if row is None or row["occurredAt"]["S"] < _at(event):
        parts = frozenset(parts)
        where = _row(event)
        # Of two runs that write at once one fails here, and its event comes again.
        dynamodb().put_item(
            TableName=where["TableName"], Item={
                **where["Key"], "occurredAt": {"S": _at(event)}, "open": {"SS": sorted(parts)},
                "expiresAt": {"N": str(int(time.time()) + KEPT_SECONDS)}, "queue": {"S": _QUEUE}, "turn": _turn(time.time())},
            ConditionExpression="attribute_not_exists(pk) OR occurredAt < :at",
            ExpressionAttributeValues={":at": {"S": _at(event)}})
        return Progress(parts, sent_at=None)
    if row["occurredAt"]["S"] > _at(event):
        raise LaterDeletion()
    if _open(row):
        _update(event, "SET turn = :turn", {":turn": _turn(time.time())})
    return Progress(_open(row), sent_at=float(row["sentAt"]["N"]) if "sentAt" in row else None)


def _open(row: dict) -> frozenset[str]:
    return frozenset((row.get("open") or {}).get("SS", ()))


def unattended(now: float) -> int:
    """How many deletions are open and have not been sent again for two days:
    after its first day only the proxy's next sending can end one."""
    request: dict[str, Any] = {
        "TableName": os.environ["EMBEDDING_QUEUE_TABLE"], "IndexName": "queue-index", "Select": "COUNT",
        "KeyConditionExpression": "#queue = :queue AND turn < :before", "FilterExpression": "attribute_exists(#open)",
        "ExpressionAttributeNames": {"#queue": "queue", "#open": "open"},
        "ExpressionAttributeValues": {":queue": {"S": _QUEUE}, ":before": _turn(now - UNATTENDED_SECONDS)}}
    found = 0
    while True:
        page = dynamodb().query(**request)
        found += page["Count"]
        if not page.get("LastEvaluatedKey"):
            return found
        request["ExclusiveStartKey"] = page["LastEvaluatedKey"]


def is_open(event: IndexEvent, part: str) -> bool:
    """Whether the event's own deletion still has the part to do."""
    row = _stored(event)
    return row is not None and row["occurredAt"]["S"] == _at(event) and part in _open(row)


def is_deleted(customer_id: str) -> bool:
    """Whether a deletion of the customer was begun, for as long as its row is kept."""
    return "Item" in dynamodb().get_item(**_key(customer_id), ConsistentRead=True)


def second_pass_sent(event: IndexEvent, now: float) -> None:
    _update(event, "SET sentAt = :now", {":now": {"N": f"{now:.3f}"}})


def done(event: IndexEvent, part: str) -> None:
    """Takes the part off the event's own deletion."""
    _update(event, "DELETE #open :part", {":part": {"SS": [part]}}, {"#open": "open"})


def _update(event: IndexEvent, change: str, values: dict, names: Optional[dict] = None) -> None:
    try:
        dynamodb().update_item(
            **_row(event), UpdateExpression=change, ConditionExpression="occurredAt = :at",
            ExpressionAttributeValues={":at": {"S": _at(event)}, **values},
            **({"ExpressionAttributeNames": names} if names else {}))
    except ClientError as e:
        # The row is a later deletion's by now, or has expired.
        if e.response["Error"]["Code"] != "ConditionalCheckFailedException":
            raise
