"""Storage on DynamoDB: the engine's existing loaders for the read side, and
generic items on the proxy's tables for turn persistence (I-9 rule 11).

The tables' key fields are their own: (customerId, <sort key>) for every
account-partitioned table this port writes (ports.storage.TABLE_KEYS); a
table that isn't listed in SORT_KEYS is refused, so a new one is a
deliberate change here.
"""
import os
from typing import Iterable, Optional

from ports.cloud.lazy import Key, boto3
from ports.storage import TABLE_KEYS

PARTITION_KEY = "customerId"
# The tables the cloud writes through this port (the turn persistence).
SORT_KEYS = {name: TABLE_KEYS[name] for name in ("Conversation", "Message", "CustomerMemories", "CustomerAIUsage")}
# Where DynamoDB's keys differ from the port's (account, key field): Message
# is keyed (conversationId, messageId), and its customerId is an attribute.
HASH_KEYS = {"Message": "conversationId"}


class CloudStorage:
    def __init__(self, dynamodb=None):
        self._dynamodb = dynamodb

    def _db(self):
        if self._dynamodb is None:
            self._dynamodb = boto3.resource("dynamodb", region_name=os.getenv("AWS_REGION", "us-east-1"))
        return self._dynamodb

    def _table(self, table: str):
        if table not in SORT_KEYS:
            raise ValueError(f"table {table!r} is not served by the storage port")
        return self._db().Table(table)

    def default_graph(self, account_id):
        from graph.graph_loader import get_default_graph_and_nodes
        return get_default_graph_and_nodes(account_id)

    def graph_by_id(self, graph_id):
        from graph.graph_loader import get_graph_and_nodes_by_id
        return get_graph_and_nodes_by_id(graph_id)

    def instruction_text(self, instruction_id, version):
        from graph.instruction_loader import get_instruction_text
        return get_instruction_text(instruction_id, version)

    def memories(self, account_id):
        from graph.nodes.memory import _load_memories
        return _load_memories(account_id)

    def record_memory_usage(self, account_id, memory_context, used):
        from graph.nodes.memory import _write_usage
        _write_usage(account_id, memory_context, used, "storage_port")

    def tool_records(self, account_id):
        from graph.customer_tools import records_for
        return records_for(account_id)

    def helper_rows(self, account_id, helper_ids):
        from graph.helper_loader import _rows
        return _rows(account_id, helper_ids)

    def conversation_lineage(self, account_id, conversation_id):
        from graph.visibility import conversation_lineage
        return conversation_lineage(account_id, conversation_id)

    def visible_results(self, account_id, results):
        from graph.visibility import visible_results
        return visible_results(account_id, results)

    def _key(self, account_id: str, table: str, key: dict) -> dict:
        sort = SORT_KEYS[table]
        hash_key = HASH_KEYS.get(table)
        if hash_key:
            return {hash_key: key[hash_key], sort: key[sort]}
        return {PARTITION_KEY: account_id, sort: key[sort]}

    def conversation_messages(self, account_id, conversation_id):
        condition = Key("conversationId").eq(conversation_id)
        kwargs = {"KeyConditionExpression": condition, "ConsistentRead": True}
        items: list[dict] = []
        while True:
            response = self._table("Message").query(**kwargs)
            items.extend(i for i in response.get("Items", []) if i.get(PARTITION_KEY, account_id) == account_id)
            last = response.get("LastEvaluatedKey")
            if not last:
                return items
            kwargs["ExclusiveStartKey"] = last

    def get_item(self, account_id, table, key):
        return self._table(table).get_item(Key=self._key(account_id, table, key), ConsistentRead=True).get("Item")

    def put_item(self, account_id, table, item):
        self._table(table).put_item(Item={**item, PARTITION_KEY: account_id})

    def update_item(self, account_id, table, key, changes):
        if not changes:
            return self.get_item(account_id, table, key)
        names = {f"#f{i}": name for i, name in enumerate(changes)}
        values = {f":v{i}": value for i, value in enumerate(changes.values())}
        expression = "SET " + ", ".join(f"#f{i} = :v{i}" for i in range(len(changes)))
        response = self._table(table).update_item(
            Key=self._key(account_id, table, key), UpdateExpression=expression,
            ExpressionAttributeNames=names, ExpressionAttributeValues=values, ReturnValues="ALL_NEW",
        )
        return response.get("Attributes")

    def delete_item(self, account_id, table, key):
        self._table(table).delete_item(Key=self._key(account_id, table, key))

    def query(self, account_id, table, *, prefix: Optional[str] = None, limit: Optional[int] = None,
              newest_first: bool = False):
        condition = Key(PARTITION_KEY).eq(account_id)
        if prefix:
            condition = condition & Key(SORT_KEYS[table]).begins_with(prefix)
        kwargs = {"KeyConditionExpression": condition, "ScanIndexForward": not newest_first}
        items: list[dict] = []
        while True:
            if limit is not None:
                kwargs["Limit"] = limit - len(items)
            response = self._table(table).query(**kwargs)
            items.extend(response.get("Items", []))
            last = response.get("LastEvaluatedKey")
            if not last or (limit is not None and len(items) >= limit):
                return items
            kwargs["ExclusiveStartKey"] = last

    def batch_get(self, account_id, table, keys: Iterable[dict]):
        wanted = [self._key(account_id, table, key) for key in keys]
        out: list[dict] = []
        for start in range(0, len(wanted), 100):
            request = {table: {"Keys": wanted[start:start + 100], "ConsistentRead": True}}
            while request:
                response = self._db().batch_get_item(RequestItems=request)
                out.extend(response.get("Responses", {}).get(table, []))
                request = response.get("UnprocessedKeys") or None
        return out
