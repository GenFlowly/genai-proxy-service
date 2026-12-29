"""The write pipeline's queue and its batch jobs, in DynamoDB.

One table holds both (DynamoPending and DynamoJobs may also be given two
tables of this same shape). The table's and the indexes' names are
constructor arguments.

    pk  (S, HASH)    the partition (the customer id)
    sk  (S, RANGE)   `item#<kind>#<key>` of a queue row, `job#<job id>` of a job, `hold`

    queue-index  GSI  HASH `queue` (S), RANGE `turn` (S)    projection ALL
    job-index    LSI  HASH `pk` (S),    RANGE `jobId` (S)   projection ALL

A local index exists only if the table is created with it.

A queue row: `kind`, `itemKey`, `version` (N), `mode`, `state`, `queuedAt`
(N, epoch seconds), `attempts` (N), `retryAt` (N, epoch seconds, 0 for at once),
`queue` = `<mode>#<state>`, `turn` = the partition, a unit separator (0x1F, which
is escaped in the partition) and `queuedAt` in digits that sort as text, and,
while submitted, `jobId`. `state` is pending, submitted or failed: a failed row
is parked, seen by the counts only.
A hold row (`sk` = `hold`): `until` (N, epoch seconds), `waits` (N), `code` (S);
it is in no index. Besides customers, `pk` names a model whose batch endpoint is
left alone: `batch-off:<model id>`, with a hold row only.
A job row: `vendor`, `model`, `submittedAt` (N), `inputCount` (N), `extra`
(M of S: the vendor's ids of the job and its file, and a mark of the key it is
sent with), `phase` (filling, submitting, submitted or ended), `attempts` (N)
and `retryAt` (N) of that phase, `refused` (M of N: since when the vendor says
of a key, by its mark, that its account does not have the job), `queue` =
`job#in_flight`, `turn` with its `submittedAt`; it has no `jobId`, so job-index
holds submitted items only.
Rows carry ids, versions, mode, state, counts and timestamps only: no text, and
no key (the mark of one, made with the job's random id, does not tell it).
`writer` is a random token of the conditional write that left the row as it is:
by it a write that the driver sent twice is known for one that was made.
A job is deleted when its vendor holds nothing of it, a row when it is closed:
the table needs no TTL.

    upsert if newer      PutItem, condition attribute_not_exists(pk) OR version < :v
                         OR (version = :v AND state = failed)
    who has rows         Query queue-index, queue = `<mode>#<state>` AND turn > :last, a page at a time,
                         each from behind the last partition of the page before
    due by mode          Query queue-index, queue = `<mode>#pending` AND turn of the partition, oldest first
    overdue              the same Query per mode, pending and submitted, up to the time, merged
    counts               Query queue-index per (mode, state), Select COUNT, up to a number
    mark submitted       UpdateItem per item, condition version = :v AND state = pending
    a job's items        Query job-index, pk = :p AND jobId = :j, consistent
    release a job        the same Query, then UpdateItem per row, condition jobId = :j
    put back, or park    UpdateItem, condition version, attempts and jobId as read, state <> failed
    close if version     DeleteItem, condition version = :v
    settle a row         DeleteItem, condition version and queuedAt as read
    an item's row        GetItem, consistent
    cancel an item       DeleteItem, condition attribute_exists(pk)
    cancel a partition   Query pk = :p AND begins_with(sk, `item#`), BatchWriteItem; DeleteItem of the hold
    cancel a kind        the same Query with `item#<kind>#`, the hold stays
    hold, end, held      PutItem, DeleteItem, GetItem of (pk, `hold`)
    record a job         PutItem
    change a job         PutItem, condition phase and attempts as read
    who has jobs         as who has rows, queue = `job#in_flight`
    a partition's jobs   Query pk = :p AND begins_with(sk, `job#`), consistent
    finish a job         DeleteItem of (pk, `job#<id>`), condition attribute_exists(pk)

Every write, and every read that names an item or a job, carries the partition
in the key and is consistent. The sweeps read queue-index: it trails the table
by a moment, so a row they list may have moved on, and the conditions above
are what decides. Who has rows or jobs, and the counts, are read across
partitions by design; a partition's many rows cost them no more than a page.
The rows not to be tried yet are read and left out here. Rows queued at the
same instant come in no promised order when a limit cuts between them. No call
scans the table.

`sk` is at most 1024 bytes: a kind holds no `#`, and kind and key together
stay under that. A partition is at most 1,000 bytes.
Every row of one mode and state shares one index partition (1,000 writes a
second), and a partition's rows stay under the 10 GB a table with a local index
allows it: both far above a queue of ids.
"""
import re
import secrets
import time
from decimal import Decimal
from typing import Callable, Optional, Sequence

from encoding_library.core import metrics
from encoding_library.core.config import MODES
from encoding_library.core.embed.protocol import BatchJob
from encoding_library.core.pipeline.stores import STATE_FAILED, STATE_PENDING, STATE_SUBMITTED, Hold, JobRow, PendingItem

PENDING_ADAPTER = "dynamo_pending"
JOBS_ADAPTER = "dynamo_jobs"

QUEUE_INDEX = "queue-index"
JOB_INDEX = "job-index"
ITEM_PREFIX = "item#"
JOB_PREFIX = "job#"
JOBS_QUEUE = "job#in_flight"
HOLD_SK = "hold"

_OPEN_STATES = (STATE_PENDING, STATE_SUBMITTED)
_ZERO = {"N": "0"}
_TURN = "\x1f"
_ESCAPE = "\x1e"
# Behind every digit of a turn.
_LAST = "~"
_PARTITIONS_PAGE = 100
_BATCH_WRITE_SIZE = 25
_BATCH_WRITE_ATTEMPTS = 8
_NAMES = {"#pk": "pk", "#sk": "sk", "#q": "queue", "#t": "turn", "#at": "queuedAt", "#v": "version", "#s": "state",
          "#m": "mode", "#j": "jobId", "#a": "attempts", "#r": "retryAt", "#p": "phase", "#w": "writer"}


def _names(expression: str) -> dict[str, str]:
    return {alias: _NAMES[alias] for alias in re.findall(r"#\w+", expression)}


def _number(value: float) -> str:
    return format(Decimal(repr(float(value))), "f")


def _conditional_failure(error: BaseException) -> bool:
    response = getattr(error, "response", None)
    return isinstance(response, dict) and response.get("Error", {}).get("Code") == "ConditionalCheckFailedException"


def _item_sk(kind: str, key: str) -> str:
    if "#" in kind:
        raise ValueError("a kind holds no '#'")
    return f"{ITEM_PREFIX}{kind}#{key}"


def _queue(mode: str, state: str) -> str:
    return f"{mode}#{state}"


def _turn(partition: str, at: Optional[float] = None) -> str:
    """Where a partition's rows of a time are in a queue; without a time, a
    place behind all of them. No other partition's rows are in between."""
    name = partition.replace(_ESCAPE, _ESCAPE + "0").replace(_TURN, _ESCAPE + "1")
    return name + _TURN + (_LAST if at is None else f"{at:020.6f}")


def _pending(row: dict) -> PendingItem:
    return PendingItem(row["pk"]["S"], row["kind"]["S"], row["itemKey"]["S"], int(row["version"]["N"]),
                       row["mode"]["S"], row["state"]["S"], float(row["queuedAt"]["N"]), row.get("jobId", {}).get("S"),
                       int(row["attempts"]["N"]), float(row["retryAt"]["N"]))


def _job(row: dict) -> JobRow:
    extra = {name: value["S"] for name, value in row.get("extra", {}).get("M", {}).items()}
    job = BatchJob(row["vendor"]["S"], row["sk"]["S"][len(JOB_PREFIX):], row["model"]["S"],
                   float(row["submittedAt"]["N"]), int(row["inputCount"]["N"]), extra)
    refused = {mark: float(since["N"]) for mark, since in row.get("refused", {}).get("M", {}).items()}
    return JobRow(row["pk"]["S"], job, row["phase"]["S"], int(row["attempts"]["N"]), float(row["retryAt"]["N"]), refused)


def _job_row(row: JobRow) -> dict:
    job, submitted_at = row.job, {"N": _number(row.job.submitted_at)}
    return {"pk": {"S": row.partition}, "sk": {"S": JOB_PREFIX + job.job_id}, "vendor": {"S": job.vendor},
            "model": {"S": job.model}, "submittedAt": submitted_at, "inputCount": {"N": str(int(job.input_count))},
            "extra": {"M": {str(name): {"S": str(value)} for name, value in dict(job.extra).items()}},
            "phase": {"S": row.phase}, "attempts": {"N": str(int(row.tries))}, "retryAt": {"N": _number(row.retry_at)},
            "refused": {"M": {mark: {"N": _number(since)} for mark, since in row.refused.items()}},
            "queue": {"S": JOBS_QUEUE}, "turn": {"S": _turn(row.partition, job.submitted_at)}}


class _Table:
    def __init__(self, table_name: str, *, client=None, queue_index: str = QUEUE_INDEX, job_index: str = JOB_INDEX,
                 region_name: Optional[str] = None, endpoint_url: Optional[str] = None):
        if not table_name:
            raise ValueError("a table name is required")
        self._table = table_name
        self._client = client
        self._queue_index = queue_index
        self._job_index = job_index
        self._region_name = region_name
        self._endpoint_url = endpoint_url

    def _dynamo(self):
        if self._client is None:
            import boto3

            self._client = boto3.client("dynamodb", region_name=self._region_name, endpoint_url=self._endpoint_url)
        return self._client

    def _pages(self, condition: str, values: dict, *, index: Optional[str] = None, consistent: bool = False,
               projection: Optional[str] = None, page_size: Optional[int] = None, count: bool = False):
        """The pages of a Query, in the key's order."""
        request: dict = {"TableName": self._table, "KeyConditionExpression": condition,
                         "ExpressionAttributeNames": _names(f"{condition} {projection or ''}"),
                         "ExpressionAttributeValues": values, "ScanIndexForward": True}
        if index is not None:
            request["IndexName"] = index
        if consistent:
            request["ConsistentRead"] = True
        if projection:
            request["ProjectionExpression"] = projection
        if page_size is not None:
            request["Limit"] = page_size
        if count:
            request["Select"] = "COUNT"
        while True:
            page = self._dynamo().query(**request)
            yield page
            if not page.get("LastEvaluatedKey"):
                return
            request["ExclusiveStartKey"] = page["LastEvaluatedKey"]

    def _queued(self, queue: str, partition: str, limit: int, *, now: float, before: Optional[float] = None) -> list[dict]:
        """The partition's first `limit` rows of a queue, oldest first: none to be tried after `now`."""
        values = {":q": {"S": queue}, ":from": {"S": _turn(partition, 0.0)}, ":to": {"S": _turn(partition, before)}}
        rows: list[dict] = []
        for page in self._pages("#q = :q AND #t BETWEEN :from AND :to", values, index=self._queue_index, page_size=limit):
            rows.extend(row for row in page.get("Items", ()) if float(row["retryAt"]["N"]) <= now
                        and (before is None or float(row["queuedAt"]["N"]) < before))
            if len(rows) >= limit:
                break
        return rows[:limit]

    def _partitions_in(self, queue: str, *, before: Optional[float] = None) -> set[str]:
        """The partitions with a row in a queue, or with one queued before a time: the first of each is its oldest."""
        found: set[str] = set()
        last: Optional[str] = None
        while True:
            condition, values = "#q = :q", {":q": {"S": queue}}
            if last is not None:
                condition += " AND #t > :last"
                values[":last"] = {"S": _turn(last)}
            page = next(self._pages(condition, values, index=self._queue_index, projection="#pk, #at",
                                    page_size=_PARTITIONS_PAGE))
            for row in page.get("Items", ()):
                if row["pk"]["S"] != last:
                    last = row["pk"]["S"]
                    if before is None or float(row["queuedAt"]["N"]) < before:
                        found.add(last)
            if not page.get("LastEvaluatedKey"):
                return found

    def _of_partition(self, partition: str, prefix: str) -> list[dict]:
        """The keys of a partition's rows under a prefix."""
        pages = self._pages("#pk = :p AND begins_with(#sk, :prefix)", {":p": {"S": partition}, ":prefix": {"S": prefix}},
                            projection="#pk, #sk", consistent=True)
        return [{"pk": row["pk"], "sk": row["sk"]} for page in pages for row in page.get("Items", ())]

    def _row(self, partition: str, sk: str) -> Optional[dict]:
        return self._dynamo().get_item(TableName=self._table, Key={"pk": {"S": partition}, "sk": {"S": sk}},
                                       ConsistentRead=True).get("Item")

    def _delete(self, partition: str, sk: str, *, version: Optional[int] = None, queued_at: Optional[float] = None) -> dict:
        """The row this call deleted (at `version`, and queued at `queued_at`,
        when given); empty when it deleted none."""
        values = {} if version is None else {":v": {"N": str(int(version))}}
        if queued_at is not None:
            values[":at"] = {"N": _number(queued_at)}
        condition = " AND ".join(f"#{name[1:]} = {name}" for name in values) or "attribute_exists(#pk)"
        request: dict = {"TableName": self._table, "Key": {"pk": {"S": partition}, "sk": {"S": sk}},
                         "ReturnValues": "ALL_OLD", "ConditionExpression": condition,
                         "ExpressionAttributeNames": _names(condition)}
        if values:
            request["ExpressionAttributeValues"] = values
        try:
            return self._dynamo().delete_item(**request).get("Attributes") or {}
        except Exception as e:
            if _conditional_failure(e):
                return {}
            raise

    def _written(self, write: Callable, token: str, condition: str, **request) -> bool:
        """Makes a conditional write that leaves `token` in the row, and says
        whether it was made. The driver sends a request again when its answer
        was lost: the second one then finds the row as the first one left it."""
        try:
            write(TableName=self._table, ConditionExpression=condition, ReturnValuesOnConditionCheckFailure="ALL_OLD",
                  **request)
            return True
        except Exception as e:
            if _conditional_failure(e):
                return e.response.get("Item", {}).get("writer", {}).get("S") == token
            raise

    def _update(self, partition: str, sk: str, assignments: str, condition: str, values: dict) -> bool:
        """`assignments`: an update expression from after its SET."""
        token, update = secrets.token_hex(8), f"SET #w = :w, {assignments}"
        return self._written(self._dynamo().update_item, token, condition, UpdateExpression=update,
                             Key={"pk": {"S": partition}, "sk": {"S": sk}},
                             ExpressionAttributeNames=_names(f"{update} {condition}"),
                             ExpressionAttributeValues={**values, ":w": {"S": token}})

    def _put(self, row: dict, condition: str, values: dict) -> bool:
        token = secrets.token_hex(8)
        return self._written(self._dynamo().put_item, token, condition, Item={**row, "writer": {"S": token}},
                             ExpressionAttributeNames=_names(condition), ExpressionAttributeValues=values)


class DynamoPending(_Table):
    def __init__(self, table_name: str, *, clock: Callable[[], float] = time.time, modes: Sequence[str] = MODES, **table):
        """`table`: client, queue_index, job_index, region_name, endpoint_url."""
        super().__init__(table_name, **table)
        self._clock = clock
        self._modes = tuple(modes)

    def upsert(self, item: PendingItem) -> bool:
        queued_at = item.queued_at or self._clock()
        row = {"pk": {"S": item.partition}, "sk": {"S": _item_sk(item.kind, item.key)}, "kind": {"S": item.kind},
               "itemKey": {"S": item.key}, "version": {"N": str(int(item.version))}, "mode": {"S": item.mode},
               "state": {"S": STATE_PENDING}, "queuedAt": {"N": _number(queued_at)},
               "queue": {"S": _queue(item.mode, STATE_PENDING)}, "turn": {"S": _turn(item.partition, queued_at)},
               "attempts": _ZERO, "retryAt": _ZERO}
        condition = "attribute_not_exists(#pk) OR #v < :v OR (#v = :v AND #s = :failed)"
        with metrics.adapter_call(PENDING_ADAPTER, "upsert"):
            return self._put(row, condition, {":v": row["version"], ":failed": {"S": STATE_FAILED}})

    @staticmethod
    def _oldest_first(rows: Sequence[dict], limit: int) -> list[PendingItem]:
        return sorted((_pending(row) for row in rows), key=lambda r: (r.state, r.queued_at, r.item))[:limit]

    def partitions_due(self, mode: str) -> list[str]:
        with metrics.adapter_call(PENDING_ADAPTER, "partitions"):
            return sorted(self._partitions_in(_queue(mode, STATE_PENDING)))

    def due(self, mode: str, partition: str, limit: int, *, now: Optional[float] = None) -> list[PendingItem]:
        with metrics.adapter_call(PENDING_ADAPTER, "due"):
            if limit <= 0:
                return []
            now = self._clock() if now is None else now
            return self._oldest_first(self._queued(_queue(mode, STATE_PENDING), partition, limit, now=now), limit)

    def partitions_overdue(self, queued_before: float) -> list[str]:
        with metrics.adapter_call(PENDING_ADAPTER, "partitions"):
            return sorted(set().union(*(self._partitions_in(_queue(mode, state), before=queued_before)
                                        for mode in self._modes for state in _OPEN_STATES)))

    def overdue(self, queued_before: float, partition: str, limit: int, *, now: Optional[float] = None) -> list[PendingItem]:
        with metrics.adapter_call(PENDING_ADAPTER, "overdue"):
            if limit <= 0:
                return []
            now = self._clock() if now is None else now
            rows = [row for mode in self._modes for state in _OPEN_STATES
                    for row in self._queued(_queue(mode, state), partition, limit, before=queued_before, now=now)]
            return self._oldest_first(rows, limit)

    def mark_submitted(self, items: Sequence[PendingItem], job_id: str) -> int:
        moved = 0
        with metrics.adapter_call(PENDING_ADAPTER, "mark_submitted"):
            for item in items:
                values = {":v": {"N": str(int(item.version))}, ":pending": {"S": STATE_PENDING},
                          ":submitted": {"S": STATE_SUBMITTED}, ":m": {"S": item.mode}, ":j": {"S": job_id},
                          ":q": {"S": _queue(item.mode, STATE_SUBMITTED)}}
                moved += self._update(item.partition, _item_sk(item.kind, item.key),
                                      "#s = :submitted, #q = :q, #j = :j", "#v = :v AND #s = :pending AND #m = :m",
                                      values)
            return moved

    def _of_job(self, job_id: str, partition: str) -> list[dict]:
        pages = self._pages("#pk = :p AND #j = :j", {":p": {"S": partition}, ":j": {"S": job_id}},
                            index=self._job_index, consistent=True)
        return [row for page in pages for row in page.get("Items", ())]

    def by_job(self, job_id: str, partition: str) -> list[PendingItem]:
        with metrics.adapter_call(PENDING_ADAPTER, "by_job"):
            return sorted((_pending(row) for row in self._of_job(job_id, partition)), key=lambda r: r.item)

    def release(self, job_id: str, partition: str) -> int:
        released = 0
        with metrics.adapter_call(PENDING_ADAPTER, "release"):
            for row in self._of_job(job_id, partition):
                values = {":j": {"S": job_id}, ":pending": {"S": STATE_PENDING},
                          ":q": {"S": _queue(row["mode"]["S"], STATE_PENDING)}}
                released += self._update(partition, row["sk"]["S"], "#s = :pending, #q = :q REMOVE #j", "#j = :j",
                                         values)
            return released

    def put_back(self, row: PendingItem, *, attempts: int, retry_at: float, mode: Optional[str] = None,
                 state: str = STATE_PENDING) -> bool:
        mode = mode or row.mode
        condition = "#v = :v AND #a = :a AND #s <> :failed AND "
        values = {":v": {"N": str(int(row.version))}, ":a": {"N": str(int(row.attempts))}, ":failed": {"S": STATE_FAILED},
                  ":s": {"S": state}, ":m": {"S": mode}, ":q": {"S": _queue(mode, state)},
                  ":n": {"N": str(int(attempts))}, ":r": {"N": _number(retry_at)}}
        if row.job_id is None:
            condition += "attribute_not_exists(#j)"
        else:
            condition += "#j = :j"
            values[":j"] = {"S": row.job_id}
        with metrics.adapter_call(PENDING_ADAPTER, "put_back"):
            return self._update(row.partition, _item_sk(row.kind, row.key),
                                "#s = :s, #m = :m, #q = :q, #a = :n, #r = :r REMOVE #j", condition, values)

    def close(self, partition: str, kind: str, key: str, version: int) -> bool:
        with metrics.adapter_call(PENDING_ADAPTER, "close"):
            return bool(self._delete(partition, _item_sk(kind, key), version=version))

    def settle(self, row: PendingItem) -> bool:
        with metrics.adapter_call(PENDING_ADAPTER, "settle"):
            return bool(self._delete(row.partition, _item_sk(row.kind, row.key), version=row.version, queued_at=row.queued_at))

    def cancel(self, partition: str, kind: str, key: str) -> bool:
        with metrics.adapter_call(PENDING_ADAPTER, "cancel"):
            return bool(self._delete(partition, _item_sk(kind, key)))

    def cancel_partition(self, partition: str, kind: Optional[str] = None) -> int:
        with metrics.adapter_call(PENDING_ADAPTER, "cancel_partition"):
            if kind is None:
                self._delete(partition, HOLD_SK)
            keys = self._of_partition(partition, ITEM_PREFIX if kind is None else _item_sk(kind, ""))
            for start in range(0, len(keys), _BATCH_WRITE_SIZE):
                requests = [{"DeleteRequest": {"Key": key}} for key in keys[start:start + _BATCH_WRITE_SIZE]]
                for attempt in range(_BATCH_WRITE_ATTEMPTS):
                    done = self._dynamo().batch_write_item(RequestItems={self._table: requests})
                    requests = done.get("UnprocessedItems", {}).get(self._table, [])
                    if not requests:
                        break
                    time.sleep(min(2.0, 0.05 * 2 ** attempt))
                else:
                    raise RuntimeError("rows of the partition could not be deleted")
            return len(keys)

    def get(self, partition: str, kind: str, key: str) -> Optional[PendingItem]:
        with metrics.adapter_call(PENDING_ADAPTER, "get"):
            row = self._row(partition, _item_sk(kind, key))
            return _pending(row) if row else None

    def of_kind(self, partition: str, kind: str) -> list[PendingItem]:
        with metrics.adapter_call(PENDING_ADAPTER, "of_kind"):
            pages = self._pages("#pk = :p AND begins_with(#sk, :prefix)",
                                {":p": {"S": partition}, ":prefix": {"S": _item_sk(kind, "")}}, consistent=True)
            return [_pending(row) for page in pages for row in page.get("Items", ())]

    def counts(self, most: Optional[int] = None) -> dict[tuple[str, str], int]:
        with metrics.adapter_call(PENDING_ADAPTER, "counts"):
            out: dict[tuple[str, str], int] = {}
            for mode in self._modes:
                for state in (*_OPEN_STATES, STATE_FAILED):
                    rows = 0
                    for page in self._pages("#q = :q", {":q": {"S": _queue(mode, state)}}, index=self._queue_index,
                                            count=True, page_size=most):
                        rows += int(page.get("Count", 0))
                        if most is not None and rows >= most:
                            break
                    if rows:
                        out[(mode, state)] = rows if most is None else min(rows, most)
            return out

    def hold(self, partition: str, hold: Optional[Hold]) -> None:
        with metrics.adapter_call(PENDING_ADAPTER, "hold"):
            if hold is None:
                self._delete(partition, HOLD_SK)
                return
            self._dynamo().put_item(TableName=self._table, Item={
                "pk": {"S": partition}, "sk": {"S": HOLD_SK}, "until": {"N": _number(hold.until)},
                "waits": {"N": str(int(hold.waits))}, "code": {"S": hold.code}})

    def held(self, partition: str) -> Optional[Hold]:
        with metrics.adapter_call(PENDING_ADAPTER, "held"):
            row = self._row(partition, HOLD_SK)
            return Hold(float(row["until"]["N"]), int(row["waits"]["N"]), row["code"]["S"]) if row else None


class DynamoJobs(_Table):
    def put(self, row: JobRow) -> None:
        with metrics.adapter_call(JOBS_ADAPTER, "put"):
            self._dynamo().put_item(TableName=self._table, Item=_job_row(row))

    def change(self, row: JobRow, new: JobRow) -> bool:
        condition = "#p = :p AND #a = :a"
        with metrics.adapter_call(JOBS_ADAPTER, "change"):
            return self._put(_job_row(new), condition, {":p": {"S": row.phase}, ":a": {"N": str(int(row.tries))}})

    def get(self, job_id: str, partition: str) -> Optional[JobRow]:
        with metrics.adapter_call(JOBS_ADAPTER, "get"):
            row = self._row(partition, JOB_PREFIX + job_id)
            return _job(row) if row else None

    def of_partition(self, partition: str) -> list[JobRow]:
        with metrics.adapter_call(JOBS_ADAPTER, "of_partition"):
            pages = self._pages("#pk = :p AND begins_with(#sk, :prefix)",
                                {":p": {"S": partition}, ":prefix": {"S": JOB_PREFIX}}, consistent=True)
            jobs = [_job(row) for page in pages for row in page.get("Items", ())]
            return sorted(jobs, key=lambda row: (row.job.submitted_at, row.job.job_id))

    def partitions(self) -> list[str]:
        with metrics.adapter_call(JOBS_ADAPTER, "partitions"):
            return sorted(self._partitions_in(JOBS_QUEUE))

    def finish(self, job_id: str, partition: str) -> bool:
        with metrics.adapter_call(JOBS_ADAPTER, "finish"):
            return bool(self._delete(partition, JOB_PREFIX + job_id))
