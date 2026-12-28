"""The engine turn's rows on DynamoDB, as the proxy keeps them
(ConversationRepository): Conversation by (customerId, conversationId),
Message by (conversationId, messageId), pendingRuns and vendors as String
Sets changed atomically, and the admin's model catalog over the bundled
price map for cost. Only a deletion sets a Conversation row's archivedAt: such
a row takes no message, run or activity again."""
import logging
import os
import random
import time
from decimal import Decimal

from ports.cloud.lazy import boto3
from turn_semantics.turn import conversation_deleted, now_iso

logger = logging.getLogger(__name__)

_CATALOG_TTL_SEC = 300.0
_LIVE_ROW = "attribute_exists(#cid) AND attribute_not_exists(#aa)"
_LIVE_ROW_NAMES = {"#cid": "conversationId", "#aa": "archivedAt"}
# A write that meets a transaction on the same row is made again, as the proxy's DynamoDbRetries does.
_CONFLICT_ATTEMPTS = 8
_CONFLICT_BASE_SEC = 0.025
_RATE_FIELDS = {
    "input": "inputCostPerMTok", "output": "outputCostPerMTok", "cache_read": "cacheReadCostPerMTok",
    "cache_write": "cacheWriteCostPerMTok", "input_audio": "inputAudioCostPerMTok",
    "output_audio": "outputAudioCostPerMTok", "cache_read_audio": "cacheReadAudioCostPerMTok",
}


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


def _reasons(error) -> set:
    """Why a transaction was cancelled; empty for any other error."""
    return {r.get("Code") for r in (getattr(error, "response", None) or {}).get("CancellationReasons", [])}


def _conflicted(error) -> bool:
    """Whether a write failed only because another transaction held one of its rows."""
    code = (getattr(error, "response", None) or {}).get("Error", {}).get("Code")
    reasons = _reasons(error)
    return code == "TransactionConflictException" or (
        "TransactionConflict" in reasons and "ConditionalCheckFailed" not in reasons)


def _written(write):
    """What `write` returns, made again while it conflicts."""
    for attempt in range(_CONFLICT_ATTEMPTS):
        try:
            return write()
        except Exception as e:
            if attempt == _CONFLICT_ATTEMPTS - 1 or not _conflicted(e):
                raise
            time.sleep(random.uniform(0, _CONFLICT_BASE_SEC * 2 ** attempt))


def _reply_config():
    """How long a call a finished reply waits for may take: with RATES_WAIT_SEC, and the pause of up to
    a second before each repeat, every try fits into the turn's SAVE_WAIT_SEC."""
    from botocore.config import Config

    return Config(connect_timeout=float(os.getenv("TURN_SAVE_CONNECT_TIMEOUT_SEC", "0.5")),
                  read_timeout=float(os.getenv("TURN_SAVE_READ_TIMEOUT_SEC", "0.9")),
                  retries={"mode": "standard", "total_max_attempts": int(os.getenv("TURN_SAVE_ATTEMPTS", "2"))})


class DynamoTurnStore:
    def __init__(self, dynamodb=None, s3=None):
        self._dynamodb = dynamodb
        self._reply_dynamodb = dynamodb
        self._s3_client = s3
        self._catalog: dict = {}

    def _db(self):
        if self._dynamodb is None:
            self._dynamodb = boto3.resource("dynamodb", region_name=os.getenv("AWS_REGION", "us-east-1"))
        return self._dynamodb

    def _reply_db(self):
        """The database for what a finished reply waits for. Not for usage: an addition repeated after a timeout can count twice."""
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

    def put_message(self, account_id, item):
        """The message and the check of its conversation's row are one transaction, as the proxy's
        createMessage: a deletion comes before both or after both."""
        stamp = now_iso()
        client = self._reply_db().meta.client
        writes = [
            {"ConditionCheck": {
                "TableName": self._conversations().name,
                "Key": {"customerId": account_id, "conversationId": item["conversationId"]},
                "ConditionExpression": _LIVE_ROW, "ExpressionAttributeNames": _LIVE_ROW_NAMES,
            }},
            {"Put": {"TableName": self._messages().name, "Item": _dynamo({**item, "createdAt": stamp, "updatedAt": stamp})}},
        ]
        try:
            _written(lambda: client.transact_write_items(TransactItems=writes))
        except Exception as e:
            if "ConditionalCheckFailed" not in _reasons(e):
                raise
            self._expire_files(account_id, item)
            raise conversation_deleted() from e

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

    def _update(self, account_id, conversation_id, expression, names, values):
        try:
            _written(lambda: self._conversations().update_item(
                Key={"customerId": account_id, "conversationId": conversation_id},
                UpdateExpression=expression, ConditionExpression=_LIVE_ROW,
                ExpressionAttributeNames={**names, **_LIVE_ROW_NAMES},
                ExpressionAttributeValues=values,
            ))
        except self._db().meta.client.exceptions.ConditionalCheckFailedException:
            pass

    def touch_conversation(self, account_id, conversation_id, vendors, replied):
        names = {"#ua": "updatedAt", "#st": "lastReplyAt" if replied else "lastReadAt"}
        values = {":now": now_iso()}
        expression = "SET #ua = :now, #st = :now"
        if vendors:
            expression += " ADD #v :vendors"
            names["#v"] = "vendors"
            values[":vendors"] = set(vendors)
        self._update(account_id, conversation_id, expression, names, values)

    def add_pending_run(self, account_id, conversation_id, entry):
        self._update(account_id, conversation_id, "ADD #pr :e", {"#pr": "pendingRuns"}, {":e": {entry}})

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
        try:
            item = self._reply_db().Table(os.getenv("AI_MODEL_CATALOG_TABLE", "AIModelCatalog")).get_item(
                Key={"aiVendor": key[0], "model": model}).get("Item")
        except Exception:
            item = None
        rates = None
        if item:
            rates = {name: float(item[field]) for name, field in _RATE_FIELDS.items() if item.get(field) is not None}
        self._catalog[key] = (time.monotonic(), rates)
        return rates
