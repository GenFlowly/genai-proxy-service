"""How a customer's part of the index stands, and when the workers ran last:
counts, times and codes, never an item's key or a text.

Everything is in the queue table. The customer's rows (their items, jobs and
hold) are the ones of encoding_library's DynamoPending, read by the customer's
id as the partition key. Each worker leaves one row of its own:

  pk      worker#<operation>, which no customer id can be
  sk      run
  at      when its last run ended, as 2026-12-27T17:00:00Z
  result  done, stopped, failed or not_configured, as index_worker_runs_total
  code    why it failed

A copy of the customer's older vectors that gets no further (index_copy) is
told among the holds.
"""
import os
from datetime import datetime, timezone
from typing import Any, Optional

from encoding_library.core.config import MODE_SYNC, RagConfig
from encoding_library.core.pipeline.stores import STATE_FAILED, STATE_PENDING, STATE_SUBMITTED
from encoding_library.utils.platform_vector_db import CUSTOMER_ID_PATTERN

from services.index_events import KINDS

VERSION = 1
WORKERS = ("sweep", "poll", "embed_pending")
# An item should have its vectors by then. One that is sent in batches is embedded without its job after the cutoff.
LATE_HOURS = 2.0

_SHOWN = {STATE_PENDING: "pending", STATE_SUBMITTED: "submitted", STATE_FAILED: "parked"}
_dynamodb = None


class BadRequest(ValueError):
    """Not a request of this version. The error is a code, and quotes nothing of it."""

    def __init__(self, code: str):
        super().__init__(code)
        self.code = code


def _client():
    global _dynamodb
    if _dynamodb is None:
        import boto3

        _dynamodb = boto3.client("dynamodb")
    return _dynamodb


def _table() -> str:
    return os.environ["EMBEDDING_QUEUE_TABLE"]


def _time(epoch_seconds: float) -> str:
    return datetime.fromtimestamp(epoch_seconds, timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def _run_key(operation: str) -> dict:
    return {"pk": {"S": f"worker#{operation}"}, "sk": {"S": "run"}}


def ran(operation: str, result: str, code: Optional[str], now: float) -> None:
    """Keeps how a worker's run ended, in place of the run before."""
    _client().put_item(TableName=_table(), Item={
        **_run_key(operation), "at": {"S": _time(now)}, "result": {"S": result}, **({"code": {"S": code}} if code else {})})


def _last_run(operation: str) -> Optional[dict]:
    row = _client().get_item(TableName=_table(), Key=_run_key(operation), ConsistentRead=True).get("Item")
    return {name: row[name]["S"] for name in ("at", "result", "code") if name in row} if row else None


def _rows(customer_id: str):
    """The customer's items, jobs and hold, without what names an item."""
    names = {"#pk": "pk", "#kind": "kind", "#state": "state", "#at": "queuedAt", "#until": "until", "#waits": "waits",
             "#code": "code"}
    request: dict[str, Any] = {
        "TableName": _table(), "KeyConditionExpression": "#pk = :customer", "ConsistentRead": True,
        "ProjectionExpression": "#kind, #state, #at, #until, #waits, #code", "ExpressionAttributeNames": names,
        "ExpressionAttributeValues": {":customer": {"S": customer_id}}}
    while True:
        page = _client().query(**request)
        yield from page["Items"]
        if not page.get("LastEvaluatedKey"):
            return
        request["ExclusiveStartKey"] = page["LastEvaluatedKey"]


def _hold(row: dict) -> dict:
    return {"code": row.get("code", {}).get("S", ""), "waits": int(row["waits"]["N"]),
            "until": _time(float(row["until"]["N"]))}


def copy_key(customer_id: str) -> dict:
    """Of the row that tells how the copy of the customer's older vectors stands (index_copy)."""
    return {"pk": {"S": f"copy#{customer_id}"}, "sk": {"S": "copy"}}


def _config() -> RagConfig:
    """How long an item may wait, as the workers have it. Where the index is, is not asked."""
    names = ("RAG_TYPE_MODES", "RAG_DEFAULT_MODE", "RAG_BATCH_CUTOFF_HOURS")
    return RagConfig.from_env({name: os.environ[name] for name in names if name in os.environ})


def of_customer(request: Any, now: float) -> dict:
    """The answer to {"customerId": ...}; BadRequest to anything else."""
    if not isinstance(request, dict) or set(request) != {"customerId"}:
        raise BadRequest("bad_request")
    customer_id = request["customerId"]
    if not isinstance(customer_id, str) or not CUSTOMER_ID_PATTERN.fullmatch(customer_id):
        raise BadRequest("bad_customerId")

    config = _config()
    kinds = {kind: {"mode": config.mode_for(kind), "pending": 0, "submitted": 0, "overdue": 0, "parked": 0,
                    "oldestAt": None} for kind in KINDS}
    oldest: dict[str, float] = {}
    holds = []
    for row in _rows(customer_id):
        if "until" in row:
            holds.append(_hold(row))
        if "kind" not in row:
            continue
        kind, state, queued_at = row["kind"]["S"], row["state"]["S"], float(row["queuedAt"]["N"])
        counts = kinds[kind]
        counts[_SHOWN[state]] += 1
        if state == STATE_FAILED:
            continue
        late = LATE_HOURS + (0.0 if counts["mode"] == MODE_SYNC else config.batch_cutoff_hours)
        counts["overdue"] += now - queued_at > late * 3600
        oldest[kind] = min(queued_at, oldest.get(kind, queued_at))
    for kind, queued_at in oldest.items():
        kinds[kind]["oldestAt"] = _time(queued_at)
    copy = _client().get_item(TableName=_table(), Key=copy_key(customer_id), ConsistentRead=True).get("Item", {})
    if "code" in copy and copy["code"]["S"] not in {hold["code"] for hold in holds}:
        holds.append(_hold(copy))
    return {"v": VERSION, "at": _time(now), "kinds": kinds, "holds": holds,
            "workers": {operation: _last_run(operation) for operation in WORKERS}}
