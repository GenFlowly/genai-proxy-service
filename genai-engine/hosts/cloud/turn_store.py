"""The engine turn's rows on DynamoDB, as the proxy keeps them
(ConversationRepository): Conversation by (customerId, conversationId),
Message by (conversationId, messageId), pendingRuns and vendors as String
Sets changed atomically, and the admin's model catalog over the bundled
price map for cost."""
import logging
import os
import time
from decimal import Decimal

from ports.cloud.lazy import boto3
from turn_semantics.turn import now_iso

logger = logging.getLogger(__name__)

_CATALOG_TTL_SEC = 300.0
# The conversation row's recentMessages, as the proxy's RecentMessage: "<saved at, epoch ms>\x1f<messageId>".
_RECENT_DELIM = "\x1f"
_RECENT_KEPT = 16
_RECENT_MOST = 32
_RECENT_YOUNG_MS = 10_000
_RECENT_MOST_YOUNG = 200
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


class DynamoTurnStore:
    def __init__(self, dynamodb=None):
        self._dynamodb = dynamodb
        self._catalog: dict = {}

    def _db(self):
        if self._dynamodb is None:
            self._dynamodb = boto3.resource("dynamodb", region_name=os.getenv("AWS_REGION", "us-east-1"))
        return self._dynamodb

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

    def put_message(self, account_id, item):
        stamp = now_iso()
        self._messages().put_item(Item=_dynamo({**item, "createdAt": stamp, "updatedAt": stamp}))
        try:
            self._name_recent(account_id, item["conversationId"], item["messageId"])
        except Exception as e:
            # The message is saved, and the proxy's message index lists it within moments.
            logger.warning("a saved message is not named on its conversation's row: %s", type(e).__name__)

    def _name_recent(self, account_id, conversation_id, message_id):
        """Names the message on its conversation's row: the proxy opens a chat
        from an index that lists a message only some moments after it is saved."""
        names = {"#rm": "recentMessages"}
        now_ms = int(time.time() * 1000)
        entry = f"{now_ms}{_RECENT_DELIM}{message_id}"
        row = self._update(account_id, conversation_id, "ADD #rm :e", names, {":e": {entry}})
        old = _surplus(row.get("recentMessages") or (), now_ms)
        if old:
            self._update(account_id, conversation_id, "DELETE #rm :e", names, {":e": old})

    def _update(self, account_id, conversation_id, expression, names, values) -> dict:
        """What the update left in the attributes it changed; empty when there is no such conversation."""
        try:
            return self._conversations().update_item(
                Key={"customerId": account_id, "conversationId": conversation_id},
                UpdateExpression=expression, ConditionExpression="attribute_exists(#cid)",
                ExpressionAttributeNames={**names, "#cid": "conversationId"},
                ExpressionAttributeValues=values, ReturnValues="UPDATED_NEW",
            ).get("Attributes") or {}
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
            item = self._db().Table(os.getenv("AI_MODEL_CATALOG_TABLE", "AIModelCatalog")).get_item(
                Key={"aiVendor": key[0], "model": model}).get("Item")
        except Exception:
            item = None
        rates = None
        if item:
            rates = {name: float(item[field]) for name, field in _RATE_FIELDS.items() if item.get(field) is not None}
        self._catalog[key] = (time.monotonic(), rates)
        return rates
