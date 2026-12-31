"""Copies the customers' older vectors to the collections by vector size, once
for each customer and with their vectors (encoding_library.adapters.zilliz_copy).

The sweep does it when its own work is done: for SECONDS_A_RUN and up to
ITEMS_A_RUN items, one customer after another, those first whose turn is
longest ago. Only their own
cluster is read and written. How far a customer's copy is, is a row of the
queue table:

  pk      copy#<customerId>, which no customer id can be
  sk      copy
  cluster a digest of the stored address: another cluster is another copy
  at      epoch seconds: when it was last gone on with, or tried to be
  state   what copy_older() goes on from
  done    whether nothing is left to copy
  code    why the last try got no further, as in a hold of the pipeline
  waits   how many tries in a row did not
  until   epoch seconds: it is not tried before then

A customer who is deleted has no copy: their deletion takes the row, a copy
that runs then finds it gone before its next group, and none is begun for them
(index_progress has a row of theirs from before that).

A copy that gets no further keeps nothing else from the customer: nothing here
puts them on hold.
"""
import hashlib
import logging
import os
import time
from collections import Counter
from typing import Iterator, NamedTuple, Optional

from botocore.exceptions import ClientError
from encoding_library.adapters.zilliz import VectorStoreFull
from encoding_library.adapters.zilliz_copy import CopyReport, copy_older
from encoding_library.core.net.time_limit import time_limit
from encoding_library.core.rag import Rag
from encoding_library.observability import count

from services import index_customers, index_progress, index_status
from services.index_codes import code_of
from services.index_customers import dynamodb

logger = logging.getLogger(__name__)

# About a minute, on clusters that answer as they should. Each item asks the records and the queue twice.
ITEMS_A_RUN = 500
# All the copies of a run have this long together, whatever the sweep has left. A cluster that answers slowly keeps no
# run from ending, and with it the next one from beginning.
SECONDS_A_RUN = 120.0
# The model of the older collections that say of none that they were made with it.
UNDESCRIBED_MODEL = "voyage/voyage-4-large"
# After a try that got no further, doubled with each more in a row.
WAIT_SECONDS, LONGEST_WAIT_SECONDS = 1800.0, 24 * 3600.0
# A full cluster has room as soon as somebody drops a collection, and they look then whether it helped.
LONGEST_WAIT_FOR_ROOM_SECONDS = 3600.0
# What is left may not be embedded now: whether it may is asked again after this.
NOT_ALLOWED_SECONDS = 6 * 3600.0


class CopyEnded(Exception):
    """The customer's row is gone: they are being deleted."""


class Stand(NamedTuple):
    """What the row says of a customer's copy."""
    cluster: str
    at: float
    state: Optional[str]
    done: bool
    code: Optional[str]
    waits: int
    until: float


def _row(customer_id: str) -> dict:
    return {"TableName": os.environ["EMBEDDING_QUEUE_TABLE"], "Key": index_status.copy_key(customer_id)}


def stand(customer_id: str) -> Optional[Stand]:
    row = dynamodb().get_item(**_row(customer_id), ConsistentRead=True).get("Item")
    if row is None:
        return None
    return Stand(row["cluster"]["S"], float(row["at"]["N"]), row.get("state", {}).get("S"), row["done"]["BOOL"],
                 row.get("code", {}).get("S"), int(row["waits"]["N"]), float(row["until"]["N"]))


def _begin(customer_id: str, cluster: str) -> None:
    where = _row(customer_id)
    dynamodb().put_item(TableName=where["TableName"], Item={
        **where["Key"], "cluster": {"S": cluster}, "at": _number(time.time()), "done": {"BOOL": False},
        "waits": _number(0), "until": _number(0)})


def _number(value: float) -> dict:
    return {"N": f"{value:.3f}".rstrip("0").rstrip(".") if value else "0"}


def _keep(customer_id: str, change: str, values: dict) -> None:
    """Raises CopyEnded when the row is gone."""
    names = {f"#{name}": name for name in ("state", "code", "until", "at", "done", "waits") if f"#{name}" in change}
    try:
        dynamodb().update_item(**_row(customer_id), UpdateExpression=change, ConditionExpression="attribute_exists(pk)",
                               ExpressionAttributeNames=names, ExpressionAttributeValues=values)
    except ClientError as e:
        if e.response["Error"]["Code"] == "ConditionalCheckFailedException":
            raise CopyEnded() from None
        raise


def _keep_end(customer_id: str, *, done: bool, code: Optional[str], waits: int, until: float) -> None:
    values = {":at": _number(time.time()), ":done": {"BOOL": done}, ":waits": _number(waits), ":until": _number(until)}
    if code is None:
        _keep(customer_id, "SET #at = :at, #done = :done, #waits = :waits, #until = :until REMOVE #code", values)
    else:
        _keep(customer_id, "SET #at = :at, #done = :done, #waits = :waits, #until = :until, #code = :code",
              {**values, ":code": {"S": code}})


def end(customer_id: str) -> None:
    """Before the customer's vectors are deleted. A copy that is running writes no further group after this."""
    dynamodb().delete_item(**_row(customer_id))


def _turns(now: float) -> Iterator[tuple[str, str, Optional[Stand]]]:
    """(customer, their cluster, how their copy stands) of each whose turn it is, the longest ago first."""
    turns = []
    for customer_id, address in index_customers.with_own_cluster():
        cluster = hashlib.sha256(address.encode("utf-8")).hexdigest()
        before = stand(customer_id)
        if before is not None and before.cluster != cluster:
            before = None
        if before is None or not before.done and before.until <= now:
            turns.append((before.at if before is not None else 0.0, customer_id, cluster, before))
    for _, customer_id, cluster, before in sorted(turns, key=lambda turn: turn[:2]):
        yield customer_id, cluster, before


def _copy(rag: Rag, customer_id: str, cluster: str, before: Optional[Stand], limit: int, deadline: float) -> Optional[CopyReport]:
    if before is None:
        _begin(customer_id, cluster)
        if index_progress.is_deleted(customer_id):
            end(customer_id)
            return None
    else:
        # Before anything that can end the process: the next run begins with another customer then.
        try:
            _keep(customer_id, "SET #at = :at", {":at": _number(time.time())})
        except CopyEnded:
            return None
    waits = before.waits if before is not None else 0
    try:
        with time_limit(lambda: deadline - time.time()):
            report = copy_older(
                rag, index_customers.own_vectors(customer_id, rag.config.vector_timeout_seconds), customer_id,
                stored=before.state if before is not None else None,
                keep=lambda state: _keep(customer_id, "SET #state = :state", {":state": {"S": state}}),
                undescribed_model=UNDESCRIBED_MODEL, limit=limit, deadline=deadline)
    except CopyEnded:
        return None
    except Exception as e:
        # What the deadline cut short is no failure of the cluster: the copy goes on when its turn comes.
        report = CopyReport({}, done=False, code=None if time.time() >= deadline else code_of(e))
    now = time.time()
    if report.code is not None:
        longest = LONGEST_WAIT_FOR_ROOM_SECONDS if report.code == VectorStoreFull.__name__ else LONGEST_WAIT_SECONDS
        waits, until = waits + 1, now + min(WAIT_SECONDS * 2 ** min(waits, 10), longest)
    else:
        waits, until = 0, 0.0 if report.done or report.looked or now >= deadline else now + NOT_ALLOWED_SECONDS
    try:
        _keep_end(customer_id, done=report.done, code=report.code, waits=waits, until=until)
    except CopyEnded:
        return None
    return report


def run(rag: Rag, deadline: float) -> None:
    """Goes on with the copies until `deadline`, in epoch seconds, or for SECONDS_A_RUN. One customer's failure is
    their row's; raises what the tables of the copies raise."""
    deadline = min(deadline, time.time() + SECONDS_A_RUN)
    left, items, ends = ITEMS_A_RUN, Counter(), Counter()
    try:
        for customer_id, cluster, before in _turns(time.time()):
            if left <= 0 or time.time() >= deadline:
                break
            report = _copy(rag, customer_id, cluster, before, left, deadline)
            if report is None:
                continue
            left -= report.looked
            items.update(report.items)
            if report.code is not None:
                count("index_copies_total", result="held", code=report.code)
                logger.warning("index_copy_held code=%s", report.code)
            elif report.done:
                ends["done"] += 1
    finally:
        for what, number in items.items():
            count("index_copied_items_total", number, result=what)
        for result, number in ends.items():
            count("index_copies_total", number, result=result)
        if items or ends:
            logger.info("index_copy items=%s customers=%s", dict(items), dict(ends))
