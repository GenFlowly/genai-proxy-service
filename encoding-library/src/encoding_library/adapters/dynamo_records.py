"""RecordStore over the cloud's DynamoDB tables: what the Lambdas index and
what the engine's search shows.

A partition is a customer id, and no row leaves a read unless it is that
customer's:

* Conversation and CustomerMemory are keyed by the customer
  id: it is the partition key of every read.
* Message is keyed by its conversation: a message is read only after the
  customer's own Conversation row (customer id, conversation id) was.
* Instructions and Parts are keyed by the item id: a load is the latest
  version by id with `creator = partition` as the request's filter, read
  consistently, and results are read the same way, one item per hit, however
  many items their creator has. Listings come from the creator index, whose
  partition key is the customer id.

A conversation document's key is the assistant message id, which does not
name a Message row without the conversation id: `load` and `exists` take it
as `parent`, or ask the host's `locate(partition, kind, key)`. Without a
locator a message asked for under a wrong conversation id looks like one that
was deleted.

Whether the customer lets chats be indexed (the profile's `indexChats`) is
not in these tables: the host asks before it ingests a conversation document.

Never writes. Never scans.
"""
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass
from typing import Any, Callable, Iterable, Iterator, Mapping, Optional, Sequence

from encoding_library.adapters import _documents as documents
from encoding_library.adapters._documents import (
    KIND_CONVERSATION, KIND_INSTRUCTION, KIND_MEMORY, KIND_PART, KINDS,
)
from encoding_library.core import metrics
from encoding_library.core.records import ParentUnknown
from encoding_library.core.types import Doc, Hit, Item

ADAPTER = "dynamo_records"
BATCH_GET_KEYS = 100
# Reads of the versioned items of one page of results at a time, within a boto client's ten connections.
LATEST_AT_ONCE = 8
CODE_PARENT_UNKNOWN = "RECORD_PARENT_UNKNOWN"
CODE_BATCH_INCOMPLETE = "RECORD_BATCH_INCOMPLETE"

Locator = Callable[[str, str, str], Optional[str]]


@dataclass(frozen=True)
class DynamoTables:
    """The source tables and the indexes that list an owner's versioned items."""
    conversations: str = "Conversation"
    messages: str = "Message"
    memories: str = "CustomerMemory"
    instructions: str = "Instructions"
    parts: str = "Parts"
    instructions_by_creator: str = "creatorIndexV2"
    parts_by_creator: str = "creatorIndex"


class RecordsUnavailable(RuntimeError):
    """The tables did not answer in full; the message is a code."""


def plain(value: Mapping[str, Any]) -> Any:
    """A DynamoDB attribute value as a plain Python value."""
    (tag, inner), = value.items()
    if tag == "S":
        return inner
    if tag == "N":
        return _number(inner)
    if tag == "BOOL":
        return bool(inner)
    if tag == "NULL":
        return None
    if tag == "L":
        return [plain(v) for v in inner]
    if tag == "M":
        return {k: plain(v) for k, v in inner.items()}
    if tag == "SS":
        return sorted(inner)
    if tag == "NS":
        return sorted(_number(n) for n in inner)
    return inner


def _number(text: str):
    try:
        return int(text)
    except ValueError:
        return float(text)


def plain_item(item: Mapping[str, Any]) -> dict:
    return {name: plain(value) for name, value in item.items()}


def _s(value: str) -> dict:
    return {"S": value}


def _usable(value) -> bool:
    return isinstance(value, str) and bool(value)


class DynamoRecords:
    def __init__(self, tables: DynamoTables = DynamoTables(), *, client=None, kinds: Iterable[str] = KINDS,
                 locate: Optional[Locator] = None, passthrough_kinds: Iterable[str] = (), consistent: bool = True,
                 batch_retries: int = 5, backoff_seconds: float = 0.05):
        """`kinds` are served from the tables. A hit of a kind in
        `passthrough_kinds` (one with no source table) is returned as it is
        when its partition is allowed; a hit of any other kind is dropped.
        `consistent` reads (load, exists) see a row written a moment before."""
        self._tables = tables
        self._client_value = client
        self._client_lock = threading.Lock()
        self._kinds = frozenset(kinds)
        unknown = sorted(self._kinds - set(KINDS))
        if unknown:
            raise ValueError(f"unknown kinds: {', '.join(unknown)}")
        self._passthrough = frozenset(passthrough_kinds) - self._kinds
        self._locate = locate
        self._consistent = consistent
        self._batch_retries = max(0, int(batch_retries))
        self._backoff_seconds = max(0.0, float(backoff_seconds))

    # --- the port --------------------------------------------------------------
    def load(self, partition: str, kind: str, key: str, parent: Optional[str] = None) -> Optional[Doc]:
        with metrics.adapter_call(ADAPTER, "load"):
            return self._load(partition, kind, key, parent)

    def exists(self, partition: str, kind: str, key: str, version: Optional[int] = None,
               parent: Optional[str] = None) -> bool:
        with metrics.adapter_call(ADAPTER, "exists"):
            if kind not in self._kinds:
                return True
            parent = parent if _usable(parent) else None
            doc = self._read(partition, kind, key, parent)
            if doc is None and kind == KIND_CONVERSATION and parent is not None and self._locate is not None:
                doc = self._read(partition, kind, key, self._locate(partition, kind, key) or parent)
            return doc is not None and (version is None or doc.version == version)

    def hydrate(self, partitions: Sequence[str], hits: Sequence[Hit]) -> list[Item]:
        with metrics.adapter_call(ADAPTER, "hydrate"):
            allowed = {p for p in partitions if _usable(p)}
            live = [h for h in hits if h.ref.partition in allowed and _usable(h.ref.key)
                    and (h.ref.kind in self._kinds or h.ref.kind in self._passthrough)]
            rows = self._rows_of(live)
            items = []
            for hit in live:
                item = self._item(hit, rows)
                if item is not None:
                    items.append(item)
            return items

    # --- beside the port -------------------------------------------------------
    def has_conversation(self, partition: str, conversation_id: str) -> bool:
        """Whether the partition has the conversation, neither deleted nor archived: one GetItem, however long it is."""
        with metrics.adapter_call(ADAPTER, "has_conversation"):
            if not _usable(partition) or not _usable(conversation_id):
                return False
            row = self._get(self._tables.conversations, {"customerId": partition, "conversationId": conversation_id})
            return row is not None and not documents.deleted(row)

    def iter_docs(self, partition: str, kind: str, *, from_conversation: Optional[str] = None) -> Iterator[Doc]:
        """Every document of a kind the partition has now, from Queries on the
        customer id. Exchanges come in the order of their conversations' ids,
        then of their own; `from_conversation`: only those of the conversations
        from this id on, and no other's messages are read."""
        metrics.count(metrics.ADAPTER_CALLS, adapter=ADAPTER, operation="iter")
        try:
            yield from self._docs(partition, kind, from_conversation)
        except Exception as e:
            metrics.count(metrics.ADAPTER_ERRORS, adapter=ADAPTER, operation="iter", code=type(e).__name__)
            raise

    def iter_keys(self, partition: str, kind: str) -> Iterator[tuple[str, int]]:
        """(key, version) of every document `load` would return for the partition."""
        for doc in self.iter_docs(partition, kind):
            yield doc.key, doc.version

    # --- documents -------------------------------------------------------------
    def _load(self, partition, kind, key, parent) -> Optional[Doc]:
        doc = self._read(partition, kind, key, parent)
        return doc if doc is not None and (parent is None or doc.parent == parent) else None

    def _read(self, partition, kind, key, parent) -> Optional[Doc]:
        if kind not in self._kinds or not _usable(partition) or not _usable(key):
            return None
        tables = self._tables
        if kind == KIND_CONVERSATION:
            return self._exchange(partition, key, parent)
        if kind == KIND_MEMORY:
            if not key.startswith(documents.MEMORY_KEY_PREFIX):
                return None
            return documents.memory_doc(partition, self._get(tables.memories, {"customerId": partition, "memoryId": key}))
        table, _, id_attribute = self._versioned(kind)
        build = documents.instruction_doc if kind == KIND_INSTRUCTION else documents.part_doc
        return build(partition, self._latest(table, id_attribute, key, partition))

    def _exchange(self, partition: str, key: str, parent: Optional[str]) -> Optional[Doc]:
        if parent is None:
            if self._locate is None:
                raise ParentUnknown(CODE_PARENT_UNKNOWN)
            parent = self._locate(partition, KIND_CONVERSATION, key)
        if not _usable(parent):
            return None
        tables = self._tables
        conversation = self._get(tables.conversations, {"customerId": partition, "conversationId": parent})
        if conversation is None or documents.deleted(conversation):
            return None
        assistant = self._get(tables.messages, {"conversationId": parent, "messageId": key})
        if assistant is None:
            return None
        previous = assistant.get("previousMessageId")
        user = self._get(tables.messages, {"conversationId": parent, "messageId": previous}) if _usable(previous) else None
        return documents.conversation_doc(partition, conversation, assistant, user)

    def _docs(self, partition: str, kind: str, from_conversation: Optional[str] = None) -> Iterator[Doc]:
        if kind not in self._kinds or not _usable(partition):
            return
        tables = self._tables
        if kind == KIND_CONVERSATION:
            for conversation in self._query(tables.conversations, "customerId", partition,
                                            first=("conversationId", from_conversation) if from_conversation else None):
                if documents.deleted(conversation) or not _usable(conversation.get("conversationId")):
                    continue
                messages = {m.get("messageId"): m
                            for m in self._query(tables.messages, "conversationId", conversation["conversationId"])}
                for message in messages.values():
                    doc = documents.conversation_doc(partition, conversation, message,
                                                     messages.get(message.get("previousMessageId")))
                    if doc is not None:
                        yield doc
        elif kind == KIND_MEMORY:
            for row in self._query(tables.memories, "customerId", partition,
                                   prefix=("memoryId", documents.MEMORY_KEY_PREFIX)):
                doc = documents.memory_doc(partition, row)
                if doc is not None:
                    yield doc
        else:
            build = documents.instruction_doc if kind == KIND_INSTRUCTION else documents.part_doc
            for row in self._latest_by_creator(kind, partition).values():
                doc = build(partition, row)
                if doc is not None:
                    yield doc

    # --- results ---------------------------------------------------------------
    def _rows_of(self, hits: Sequence[Hit]) -> dict[tuple, dict]:
        """The rows the hits need, by (kind, partition, row id): one batch
        read per table, and one query per versioned item."""
        tables = self._tables
        conversations: dict[tuple[str, str], None] = {}
        memories: dict[tuple[str, str], None] = {}
        versioned: dict[tuple[str, str, str], None] = {}
        for hit in hits:
            partition, kind, key = hit.ref.partition, hit.ref.kind, hit.ref.key
            if kind == KIND_CONVERSATION:
                parent = documents.conversation_parent(hit)
                if parent is not None:
                    conversations[(partition, parent)] = None
            elif kind == KIND_MEMORY:
                if key.startswith(documents.MEMORY_KEY_PREFIX):
                    memories[(partition, key)] = None
            elif kind in (KIND_INSTRUCTION, KIND_PART):
                versioned[(kind, partition, key)] = None
        rows: dict[tuple, dict] = {}
        for kind, table, attribute, wanted in ((KIND_CONVERSATION, tables.conversations, "conversationId", conversations),
                                               (KIND_MEMORY, tables.memories, "memoryId", memories)):
            keys = [{"customerId": _s(partition), attribute: _s(row_id)} for partition, row_id in wanted]
            for row in self._batch_get(table, keys):
                rows[(kind, row.get("customerId"), row.get(attribute))] = row
        rows.update(self._latest_of(list(versioned)))
        return rows

    def _latest_of(self, wanted: Sequence[tuple[str, str, str]]) -> dict[tuple, dict]:
        """The newest version's row of each (kind, partition, item id) that the partition created."""
        def read(item: tuple[str, str, str]) -> Optional[dict]:
            kind, partition, item_id = item
            table, _, id_attribute = self._versioned(kind)
            return self._latest(table, id_attribute, item_id, partition, consistent=False)

        if len(wanted) < 2:
            found = [read(item) for item in wanted]
        else:
            self._client()
            with ThreadPoolExecutor(min(LATEST_AT_ONCE, len(wanted)), thread_name_prefix="records") as pool:
                found = list(pool.map(read, wanted))
        return {item: row for item, row in zip(wanted, found) if row is not None}

    def _versioned(self, kind: str) -> tuple[str, str, str]:
        """(table, creator index, id attribute)"""
        tables = self._tables
        if kind == KIND_INSTRUCTION:
            return tables.instructions, tables.instructions_by_creator, "instructionId"
        return tables.parts, tables.parts_by_creator, "partId"

    def _item(self, hit: Hit, rows: Mapping[tuple, dict]) -> Optional[Item]:
        partition, kind, key = hit.ref.partition, hit.ref.kind, hit.ref.key
        if kind in self._passthrough:
            return documents.passthrough_item(hit)
        if kind == KIND_CONVERSATION:
            return documents.conversation_item(hit, rows.get((kind, partition, documents.conversation_parent(hit))))
        row = rows.get((kind, partition, key))
        if kind == KIND_MEMORY:
            return documents.memory_item(hit, row)
        if kind == KIND_INSTRUCTION:
            return documents.instruction_item(hit, row)
        return documents.part_item(hit, row)

    # --- reads -----------------------------------------------------------------
    def _client(self):
        if self._client_value is None:
            with self._client_lock:
                if self._client_value is None:
                    import boto3

                    self._client_value = boto3.client("dynamodb")
        return self._client_value

    def _get(self, table: str, key: Mapping[str, str]) -> Optional[dict]:
        response = self._client().get_item(TableName=table, Key={name: _s(value) for name, value in key.items()},
                                           ConsistentRead=self._consistent)
        item = response.get("Item")
        return plain_item(item) if item else None

    def _latest(self, table: str, id_attribute: str, item_id: str, partition: str, *,
                consistent: Optional[bool] = None) -> Optional[dict]:
        """The newest version's row when the partition created it."""
        response = self._client().query(
            TableName=table, KeyConditionExpression="#id = :id", FilterExpression="#creator = :partition",
            ExpressionAttributeNames={"#id": id_attribute, "#creator": "creator"},
            ExpressionAttributeValues={":id": _s(item_id), ":partition": _s(partition)},
            ScanIndexForward=False, Limit=1, ConsistentRead=self._consistent if consistent is None else consistent)
        items = response.get("Items") or []
        row = plain_item(items[0]) if items else None
        return row if row is not None and row.get("creator") == partition else None

    def _latest_by_creator(self, kind: str, partition: str) -> dict[str, dict]:
        """The newest version's row of every item the partition created, by item id."""
        table, index, id_attribute = self._versioned(kind)
        latest: dict[str, dict] = {}
        for row in self._query(table, "creator", partition, index=index):
            item_id = row.get(id_attribute)
            if not _usable(item_id) or row.get("creator") != partition:
                continue
            version = documents.as_int(row.get("version"), 1)
            if item_id not in latest or version >= documents.as_int(latest[item_id].get("version"), 1):
                latest[item_id] = row
        return latest

    def _query(self, table: str, attribute: str, value: str, *, index: Optional[str] = None,
               prefix: Optional[tuple[str, str]] = None, first: Optional[tuple[str, str]] = None) -> Iterator[dict]:
        """Every row under one partition key value (of the table, or of an
        index), in the order of the sort key: those whose sort key has the
        `prefix`, or is `first` or after it. Each is (attribute, value)."""
        request: dict[str, Any] = {"TableName": table, "KeyConditionExpression": "#pk = :pk",
                                   "ExpressionAttributeNames": {"#pk": attribute},
                                   "ExpressionAttributeValues": {":pk": _s(value)}}
        if index is not None:
            request["IndexName"] = index
        for condition, sort_key in ((" AND begins_with(#sk, :sk)", prefix), (" AND #sk >= :sk", first)):
            if sort_key is not None:
                request["KeyConditionExpression"] += condition
                request["ExpressionAttributeNames"]["#sk"] = sort_key[0]
                request["ExpressionAttributeValues"][":sk"] = _s(sort_key[1])
        client = self._client()
        while True:
            response = client.query(**request)
            for item in response.get("Items") or []:
                yield plain_item(item)
            start = response.get("LastEvaluatedKey")
            if not start:
                return
            request["ExclusiveStartKey"] = start

    def _batch_get(self, table: str, keys: Sequence[Mapping[str, Any]]) -> list[dict]:
        rows: list[dict] = []
        client = self._client()
        for offset in range(0, len(keys), BATCH_GET_KEYS):
            pending = list(keys[offset:offset + BATCH_GET_KEYS])
            attempt = 0
            while pending:
                response = client.batch_get_item(RequestItems={table: {"Keys": pending}})
                rows += [plain_item(item) for item in (response.get("Responses") or {}).get(table) or []]
                pending = ((response.get("UnprocessedKeys") or {}).get(table) or {}).get("Keys") or []
                if pending:
                    attempt += 1
                    if attempt > self._batch_retries:
                        raise RecordsUnavailable(CODE_BATCH_INCOMPLETE)
                    time.sleep(self._backoff_seconds * (2 ** (attempt - 1)))
        return rows
