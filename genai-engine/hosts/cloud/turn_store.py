"""The engine turn's rows on DynamoDB, as the proxy keeps them
(ConversationRepository): Conversation by (customerId, conversationId),
Message by (conversationId, messageId), pendingRuns and vendors as String
Sets changed atomically, and the admin's model catalog over the bundled
price map for cost. Only a deletion sets a Conversation row's archivedAt: such
a row takes no message, run or activity again."""
import datetime
import logging
import os
import random
import time
import uuid
from concurrent.futures import ThreadPoolExecutor
from decimal import Decimal

from ports.cloud.lazy import boto3
from turn_semantics.turn import NewerReplyStored, StoreAway, conversation_deleted, now_iso

logger = logging.getLogger(__name__)

_CATALOG_TTL_SEC = 300.0
# The conversation row's recentMessages, as the proxy's RecentMessage: "<saved at, epoch ms>\x1f<messageId>".
_RECENT_DELIM = "\x1f"
_RECENT_KEPT = 16
_RECENT_MOST = 32
_RECENT_YOUNG_MS = 10_000
_RECENT_MOST_YOUNG = 200
_LIVE_ROW = "attribute_exists(#cid) AND attribute_not_exists(#aa)"
_LIVE_ROW_NAMES = {"#cid": "conversationId", "#aa": "archivedAt"}
# A call that may succeed a moment later is made again, as the proxy's DynamoDbRetries does.
_ATTEMPTS = 8
_PAUSE_BASE_SEC = 0.025
_PAUSE_MAX_SEC = 1.0
# How long a call that holds a turn up may take with all its repeats: the save of a prompt, the mark of a pending run, a price.
_WAITED_SEC = 3.8
_SAVE_THREADS = 8  # within the ten connections of the client
# The reasons of a cancelled transaction, and the errors of a call, that are over a moment later.
_PASSING_REASONS = {"TransactionConflict", "ThrottlingError", "ProvisionedThroughputExceeded"}
_PASSING_CODES = {"TransactionConflictException", "TransactionInProgressException", "ThrottlingException",
                  "ProvisionedThroughputExceededException", "RequestLimitExceeded"}
_RATE_FIELDS = {
    "input": "inputCostPerMTok", "output": "outputCostPerMTok", "cache_read": "cacheReadCostPerMTok",
    "cache_write": "cacheWriteCostPerMTok", "input_audio": "inputAudioCostPerMTok",
    "output_audio": "outputAudioCostPerMTok", "cache_read_audio": "cacheReadAudioCostPerMTok",
}


# What DynamoDB takes as one item, less what a prompt's row gets when it is saved and later: its times and number,
# a snapshot's mark, the message it was forked from.
_LARGEST_PROMPT_BYTES = 400 * 1024 - 4 * 1024


def _stored_bytes(value) -> int:
    """What DynamoDB counts [value] as, never less: names and strings in UTF-8."""
    if isinstance(value, str):
        return len(value.encode("utf-8", "surrogatepass"))
    if isinstance(value, bool) or value is None:
        return 1
    if isinstance(value, dict):
        return 3 + sum(1 + _stored_bytes(k) + _stored_bytes(v) for k, v in value.items())
    if isinstance(value, (list, tuple, set)):
        return 3 + sum(1 + _stored_bytes(v) for v in value)
    return 21


def _dynamo(value):
    """Floats as Decimal, as boto3's resource layer needs them."""
    if isinstance(value, bool):
        return value
    if isinstance(value, float):
        return Decimal(str(value))
    if isinstance(value, dict):
        return {k: _dynamo(v) for k, v in value.items()}
    if isinstance(value, list):
        return [_dynamo(v) for v in value]
    return value


def _epoch_ms(stamp: str) -> int:
    return int(datetime.datetime.fromisoformat(stamp).timestamp() * 1000)


def _surplus(entries, now_ms: int) -> set:
    """The recentMessages to drop so the newest stay, and those the proxy's
    message index may not list yet; none while there are few."""
    if len(entries) <= _RECENT_MOST:
        return set()

    def saved_at(entry):
        at = entry.partition(_RECENT_DELIM)[0]
        return int(at) if at.isdecimal() else 0

    newest_first = sorted(entries, key=saved_at, reverse=True)
    old = {e for e in newest_first[_RECENT_KEPT:] if saved_at(e) < now_ms - _RECENT_YOUNG_MS}
    return old | set(newest_first[_RECENT_MOST_YOUNG:])


def _plain(value):
    if isinstance(value, Decimal):
        return int(value) if value == value.to_integral_value() else float(value)
    if isinstance(value, dict):
        return {k: _plain(v) for k, v in value.items()}
    if isinstance(value, (list, tuple)):
        return [_plain(v) for v in value]
    if isinstance(value, set):
        return sorted(_plain(v) for v in value)
    return value


def _reasons(error) -> list:
    """Why each write of a transaction was cancelled, in their order; empty for any other error."""
    return [r.get("Code") for r in (getattr(error, "response", None) or {}).get("CancellationReasons", [])]


def _conflicted(error) -> bool:
    """Whether a write failed because a transaction held its row."""
    return (getattr(error, "response", None) or {}).get("Error", {}).get("Code") == "TransactionConflictException"


def _passing(error) -> bool:
    """Whether the same call may succeed a moment later: the database was busy or away, or another
    transaction held a row. A transaction that anything else had a part in stays cancelled."""
    from botocore import exceptions

    response = getattr(error, "response", None)
    if response is None:
        return isinstance(error, (exceptions.ConnectionError, exceptions.HTTPClientError))
    reasons = set(_reasons(error)) - {"None"}
    if reasons:
        return reasons <= _PASSING_REASONS
    return (response.get("Error", {}).get("Code") in _PASSING_CODES
            or response.get("ResponseMetadata", {}).get("HTTPStatusCode", 0) >= 500)


def _repeated(call, passes=_conflicted, within=None):
    """What `call` returns, made again while its failure `passes`: _ATTEMPTS times in all or, with
    `within`, for as long as one more try, however slow, ends that many seconds after the first began."""
    last_start = None if within is None else time.monotonic() + within - sum(_reply_timeouts())
    attempt = 0
    while True:
        try:
            return call()
        except Exception as e:
            left = None if last_start is None else last_start - time.monotonic()
            over = attempt == _ATTEMPTS - 1 if left is None else left <= 0
            if over or not passes(e):
                raise
            pause = random.uniform(0, min(_PAUSE_MAX_SEC, _PAUSE_BASE_SEC * 2 ** min(attempt, _ATTEMPTS)))
            time.sleep(pause if left is None else min(pause, left))
        attempt += 1


def _reply_timeouts() -> tuple[float, float]:
    """The seconds to connect and to read of one try of a call that a turn waits for."""
    return float(os.getenv("TURN_SAVE_CONNECT_TIMEOUT_SEC", "0.5")), float(os.getenv("TURN_SAVE_READ_TIMEOUT_SEC", "0.9"))


def _reply_config():
    """One try per call: _repeated makes the next."""
    from botocore.config import Config

    connect, read = _reply_timeouts()
    return Config(connect_timeout=connect, read_timeout=read, retries={"mode": "standard", "total_max_attempts": 1})


class DynamoTurnStore:
    def __init__(self, dynamodb=None, s3=None):
        # A database that doesn't answer holds a turn's other writes, and their threads, for minutes.
        self.save_threads = ThreadPoolExecutor(max_workers=_SAVE_THREADS, thread_name_prefix="save-reply")
        self._dynamodb = dynamodb
        self._reply_dynamodb = dynamodb
        self._s3_client = s3
        self._catalog: dict = {}

    def _db(self):
        if self._dynamodb is None:
            self._dynamodb = boto3.resource("dynamodb", region_name=os.getenv("AWS_REGION", "us-east-1"))
        return self._dynamodb

    def _reply_db(self):
        """The database for what a turn waits for. Not for usage: an addition repeated after a timeout can count twice."""
        if self._reply_dynamodb is None:
            self._reply_dynamodb = boto3.resource("dynamodb", region_name=os.getenv("AWS_REGION", "us-east-1"), config=_reply_config())
        return self._reply_dynamodb

    def _s3(self):
        if self._s3_client is None:
            self._s3_client = boto3.client("s3")
        return self._s3_client

    def _conversations(self):
        return self._db().Table(os.getenv("CONVERSATION_TABLE", "Conversation"))

    def _messages(self):
        return self._db().Table(os.getenv("MESSAGE_TABLE", "Message"))

    def conversation(self, account_id, conversation_id):
        item = self._conversations().get_item(
            Key={"customerId": account_id, "conversationId": conversation_id}, ConsistentRead=True).get("Item")
        return _plain(item) if item else None

    def create_conversation(self, account_id, row):
        self._conversations().put_item(Item=_dynamo({**row, "customerId": account_id}))

    def conversation_messages(self, account_id, conversation_id):
        from ports.cloud.lazy import Key

        kwargs = {"KeyConditionExpression": Key("conversationId").eq(conversation_id), "ConsistentRead": True}
        items = []
        while True:
            response = self._messages().query(**kwargs)
            items.extend(_plain(i) for i in response.get("Items", []))
            last = response.get("LastEvaluatedKey")
            if not last:
                return items
            kwargs["ExclusiveStartKey"] = last

    def has_room_for(self, item):
        return _stored_bytes(item) <= _LARGEST_PROMPT_BYTES

    def put_message(self, account_id, item, at=None):
        """The message and its name on its conversation's row are one transaction: a deletion comes
        before both or after both, as with the proxy's createMessage, and the proxy opens a chat from
        an index that lists a message only some moments after it is saved. All of it, its token too, follows
        from the message and `at`: the same call again is the same transaction to DynamoDB, for ten minutes,
        so a message stored by a try whose answer was lost isn't stored again after a deletion. A reply is
        tried once per call, and never replaces one with its id that ended later: that was asked for since."""
        stamp = at or now_iso()
        put = {"TableName": self._messages().name, "Item": _dynamo({**item, "createdAt": stamp, "updatedAt": stamp})}
        reply = item.get("role") == "assistant"
        if reply:
            put |= {"ConditionExpression": "attribute_not_exists(createdAt) OR createdAt <= :own",
                    "ExpressionAttributeValues": {":own": stamp}}
        client = self._reply_db().meta.client
        writes = [
            {"Update": {
                "TableName": self._conversations().name,
                "Key": {"customerId": account_id, "conversationId": item["conversationId"]},
                "UpdateExpression": "ADD #rm :e", "ConditionExpression": _LIVE_ROW,
                "ExpressionAttributeNames": {**_LIVE_ROW_NAMES, "#rm": "recentMessages"},
                "ExpressionAttributeValues": {":e": {f"{_epoch_ms(stamp)}{_RECENT_DELIM}{item['messageId']}"}},
            }},
            {"Put": put},
        ]
        token = uuid.uuid5(uuid.NAMESPACE_OID, _RECENT_DELIM.join((item["conversationId"], item["messageId"], stamp))).hex

        def write():
            client.transact_write_items(TransactItems=writes, ClientRequestToken=token)

        try:
            write() if reply else _repeated(write, _passing, _WAITED_SEC)
        except Exception as e:
            if reply and _passing(e):
                raise StoreAway() from e
            if "ConditionalCheckFailed" not in _reasons(e):
                raise
            self._expire_files(account_id, item)
            raise (conversation_deleted() if _reasons(e)[0] == "ConditionalCheckFailed" else NewerReplyStored()) from e

    def reply_time(self, account_id, conversation_id, message_id):
        stored = self._messages().get_item(Key={"conversationId": conversation_id, "messageId": message_id}, ConsistentRead=True,
                                           ProjectionExpression="customerId, createdAt").get("Item") or {}
        return stored.get("createdAt") if stored.get("customerId") == account_id else None

    def _expire_files(self, account_id, reply):
        """The files a refused reply made: no message names them, so no deletion finds them. This
        host may not delete objects, so the bucket's rule for scratch files expires them."""
        if reply.get("role") != "assistant":
            return
        for file in reply.get("attachments") or []:
            if not str(file.get("s3Key") or "").startswith(f"customers/{account_id}/"):
                continue
            try:
                self._s3().put_object_tagging(Bucket=os.environ.get("ATTACHMENTS_BUCKET", ""), Key=file["s3Key"],
                                              Tagging={"TagSet": [{"Key": "retention", "Value": "scratch"}]})
            except Exception as e:
                logger.warning("A file of a refused reply could not be set to expire: %s", type(e).__name__)

    def _update(self, account_id, conversation_id, expression, names, values, returned="NONE", waited=False) -> dict:
        """What the row holds then, with returned="ALL_NEW"; empty when there is no such conversation. With
        `waited`, for a change that can be made twice, a database that is away fails it within _WAITED_SEC."""
        table = self._reply_db().Table(self._conversations().name) if waited else self._conversations()
        try:
            return _repeated(lambda: table.update_item(
                Key={"customerId": account_id, "conversationId": conversation_id},
                UpdateExpression=expression, ConditionExpression=_LIVE_ROW,
                ExpressionAttributeNames={**names, **_LIVE_ROW_NAMES},
                ExpressionAttributeValues=values, ReturnValues=returned,
            ), *((_passing, _WAITED_SEC) if waited else ())).get("Attributes") or {}
        except self._db().meta.client.exceptions.ConditionalCheckFailedException:
            return {}

    def touch_conversation(self, account_id, conversation_id, vendors, replied):
        names = {"#ua": "updatedAt", "#st": "lastReplyAt" if replied else "lastReadAt"}
        values = {":now": now_iso()}
        expression = "SET #ua = :now, #st = :now"
        if vendors:
            expression += " ADD #v :vendors"
            names["#v"] = "vendors"
            values[":vendors"] = set(vendors)
        row = self._update(account_id, conversation_id, expression, names, values, returned="ALL_NEW")
        old = _surplus(row.get("recentMessages") or (), int(time.time() * 1000))
        if old:
            self._update(account_id, conversation_id, "DELETE #rm :e", {"#rm": "recentMessages"}, {":e": old})

    def add_pending_run(self, account_id, conversation_id, entry):
        self._update(account_id, conversation_id, "ADD #pr :e", {"#pr": "pendingRuns"}, {":e": {entry}}, waited=True)

    def remove_pending_run(self, account_id, conversation_id, entry):
        self._update(account_id, conversation_id, "DELETE #pr :e", {"#pr": "pendingRuns"}, {":e": {entry}})

    def set_title(self, account_id, conversation_id, title):
        """No first-prompt title in the cloud: the proxy still runs the title
        agent for a new conversation (UA-587), and POST /conversation/title
        would return a stored title instead of generating one."""

    def add_usage(self, account_id, rollup):
        table = self._db().Table(os.getenv("CUSTOMER_API_USAGE_TABLE", "CustomerAIUsage"))
        for row in rollup:
            names = {"#cat": "category", "#ven": "vendor", "#d3": "dim3"}
            values = {":cat": "llm", ":ven": row["vendor"], ":d3": row["model"]}
            adds = []
            for i, (attribute, value) in enumerate(row["add"].items()):
                names[f"#a{i}"] = attribute
                values[f":a{i}"] = _dynamo(value)
                adds.append(f"#a{i} :a{i}")
            table.update_item(
                Key={"customerId": account_id, "usageDate": row["key"]},
                UpdateExpression="SET #cat = :cat, #ven = :ven, #d3 = :d3 ADD " + ", ".join(adds),
                ExpressionAttributeNames=names, ExpressionAttributeValues=values,
            )

    def catalog_rates(self, vendor: str, model: str):
        """The admin's AIModelCatalog rates, cached for a few minutes."""
        from turn_semantics.ids import vendor_name

        key = (vendor_name(vendor), model)
        hit = self._catalog.get(key)
        if hit is not None and time.monotonic() - hit[0] < _CATALOG_TTL_SEC:
            return hit[1]
        catalog = os.getenv("AI_MODEL_CATALOG_TABLE", "AIModelCatalog")
        try:
            item = _repeated(lambda: self._reply_db().Table(catalog).get_item(
                Key={"aiVendor": key[0], "model": model}), _passing, _WAITED_SEC).get("Item")
        except Exception:
            item = None
        rates = None
        if item:
            rates = {name: float(item[field]) for name, field in _RATE_FIELDS.items() if item.get(field) is not None}
        self._catalog[key] = (time.monotonic(), rates)
        return rates
