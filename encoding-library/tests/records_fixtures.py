"""Rows as the proxy's repositories write them, put into DynamoDB Local and
into a SQLite item store shaped like the Mac sidecar's, for the record-store
tests. A row is a dict in the cloud tables' attribute names."""
import json
import os
import tempfile
import uuid

from encoding_library.adapters.dynamo_records import DynamoRecords, DynamoTables
from encoding_library.adapters.sqlite_db import Database
from encoding_library.core.types import ChunkRef, Hit

ENDPOINT_ENV = "RAG_TEST_DYNAMODB_ENDPOINT"
SKIP_REASON = f"{ENDPOINT_ENV} is not set (DynamoDB Local: docker run -p <port>:8000 amazon/dynamodb-local)"
CREATED = "2026-12-20T10:00:00Z"
UPDATED = "2026-12-20T10:00:05.250Z"
UPDATED_MS = 1797760805250


def dynamo_endpoint():
    return os.environ.get(ENDPOINT_ENV) or None


def dynamo_client():
    import boto3

    return boto3.client("dynamodb", endpoint_url=dynamo_endpoint(), region_name="us-east-1",
                        aws_access_key_id="local", aws_secret_access_key="local")


def attribute(value):
    if isinstance(value, bool):
        return {"BOOL": value}
    if isinstance(value, str):
        return {"S": value}
    if isinstance(value, (int, float)):
        return {"N": str(value)}
    if isinstance(value, (set, frozenset)):
        return {"SS": sorted(value)}
    if isinstance(value, (list, tuple)):
        return {"L": [attribute(v) for v in value]}
    if isinstance(value, dict):
        return {"M": {k: attribute(v) for k, v in value.items()}}
    if value is None:
        return {"NULL": True}
    raise TypeError(type(value).__name__)


def new_customer() -> str:
    return f"CU-{uuid.uuid4().hex[:10]}"


# --- rows (ConversationRepository, MemoryRepository, InstructionRepository, PartRepository) ---

def conversation_row(customer, conversation_id, *, title="Trip", space=None, archived_at=None, created=CREATED,
                     updated=UPDATED):
    row = {"customerId": customer, "conversationId": conversation_id, "client": "react-app", "createdAt": created,
           "updatedAt": updated, "vendors": {"ANTHROPIC"}, "lastReplyAt": updated}
    if title is not None:
        row["title"] = title
    if space == "build":
        row.update(space="build", buildCustomerId=customer)
    if archived_at:
        row["archivedAt"] = archived_at
    return row


def message_row(customer, conversation_id, message_id, role, text, *, previous="", created=CREATED, updated=UPDATED):
    row = {"conversationId": conversation_id, "messageId": message_id, "customerId": customer, "sequence": 0,
           "client": "react-app", "aiConfig": [{"aiVendor": "ANTHROPIC", "model": "claude-fable-5-2"}], "role": role,
           "text": text, "systemPrompt": "", "previousMessageId": previous, "instructionId": "", "instructionVersion": "",
           "createdAt": created, "updatedAt": updated}
    if role == "assistant":
        row.update(inputTokens=12, outputTokens=34, totalTokens=46, stopReason="end_turn")
    return row


def memory_row(customer, memory_id, text, *, kind="EPISODIC", category=None, version=1, placements=None, created=CREATED,
               updated=UPDATED):
    row = {"customerId": customer, "memoryId": memory_id, "text": text, "kind": kind, "sourceType": "CONVERSATION",
           "createdAt": created, "updatedAt": updated, "placements": placements or {"PROFILE": kind}, "version": version,
           "rev": version, "history": "VERSIONS"}
    if category is not None:
        row["category"] = category
    return row


def instruction_row(creator, instruction_id, version, name, instructions, *, category=None, tags=None, created=CREATED):
    row = {"instructionId": instruction_id, "creator": creator, "name": name, "instructions": instructions,
           "version": version, "createdAt": created, "updatedAt": created}
    if category is not None:
        row.update(category=category, icon="sparkles", color="#445566")
    if tags:
        row["tags"] = list(tags)
    return row


def part_row(creator, part_id, version, name, text, *, created=CREATED):
    return {"partId": part_id, "version": version, "creator": creator, "name": name, "text": text, "createdAt": created,
            "updatedAt": created}


def hit(partition, kind, key, *, text="a matching chunk", parent=None, scope=None, cosine=0.82, created_at=CREATED,
        meta=None, keyword_rank=None, vector_rank=1):
    return Hit(ChunkRef(partition, kind, key, 0), text=text, scope=scope, parent=parent, created_at=created_at,
               meta=dict(meta or {}), cosine=cosine, keyword_rank=keyword_rank, vector_rank=vector_rank)


def hit_of(doc, **overrides):
    """A hit on the first chunk of a loaded document."""
    fields = {"parent": doc.parent, "scope": doc.scope, "created_at": doc.created_at, "meta": doc.meta}
    return hit(doc.partition, doc.kind, doc.key, **{**fields, **overrides})


# --- the two stores ----------------------------------------------------------------

_SCHEMAS = {
    "conversations": (("customerId", "S"), ("conversationId", "S"), None),
    "messages": (("conversationId", "S"), ("messageId", "S"), None),
    "memories": (("customerId", "S"), ("memoryId", "S"), None),
    "instructions": (("instructionId", "S"), ("version", "N"), "instructions_by_creator"),
    "parts": (("partId", "S"), ("version", "N"), "parts_by_creator"),
}
_TABLE_OF = {"conversation": "conversations", "message": "messages", "memory": "memories",
             "instruction": "instructions", "part": "parts"}


class DynamoSandbox:
    """The five source tables under unique names, with the production key schemas and creator indexes."""

    def __init__(self):
        self.client = dynamo_client()
        suffix = uuid.uuid4().hex[:8]
        defaults = DynamoTables()
        self.tables = DynamoTables(**{field: f"{getattr(defaults, field)}-{suffix}" for field in _SCHEMAS},
                                   instructions_by_creator=defaults.instructions_by_creator,
                                   parts_by_creator=defaults.parts_by_creator)
        for field, (partition_key, sort_key, index) in _SCHEMAS.items():
            definitions = {partition_key, sort_key}
            request = {
                "TableName": getattr(self.tables, field), "BillingMode": "PAY_PER_REQUEST",
                "KeySchema": [{"AttributeName": partition_key[0], "KeyType": "HASH"},
                              {"AttributeName": sort_key[0], "KeyType": "RANGE"}],
            }
            if index is not None:
                definitions.add(("creator", "S"))
                request["GlobalSecondaryIndexes"] = [{
                    "IndexName": getattr(self.tables, index), "Projection": {"ProjectionType": "ALL"},
                    "KeySchema": [{"AttributeName": "creator", "KeyType": "HASH"},
                                  {"AttributeName": "version", "KeyType": "RANGE"}]}]
            request["AttributeDefinitions"] = [{"AttributeName": n, "AttributeType": t} for n, t in sorted(definitions)]
            self.client.create_table(**request)

    def put(self, what: str, row: dict, account=None) -> None:
        self.client.put_item(TableName=getattr(self.tables, _TABLE_OF[what]),
                             Item={name: attribute(value) for name, value in row.items()})

    def delete(self, what: str, key: dict, account=None) -> None:
        self.client.delete_item(TableName=getattr(self.tables, _TABLE_OF[what]),
                                Key={name: attribute(value) for name, value in key.items()})

    def records(self, **options) -> DynamoRecords:
        options.setdefault("backoff_seconds", 0)
        return DynamoRecords(self.tables, client=options.pop("client", self.client), **options)

    def close(self) -> None:
        for field in _SCHEMAS:
            self.client.delete_table(TableName=getattr(self.tables, field))


_ITEMS = """
CREATE TABLE items (
    account_id TEXT    NOT NULL,
    tbl        TEXT    NOT NULL,
    pk         TEXT    NOT NULL,
    body       TEXT    NOT NULL CHECK (json_valid(body)),
    updated_at INTEGER NOT NULL DEFAULT (CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER)),
    PRIMARY KEY (account_id, tbl, pk)
)"""
_MAC = {"conversation": ("Conversation", "conversationId"), "message": ("Message", "messageId"),
        "memory": ("CustomerMemory", "memoryId"),
        "instruction": ("Instructions", "instructionKey"), "part": ("Parts", "partKey")}


def _json_value(value):
    return sorted(value) if isinstance(value, (set, frozenset)) else str(value)


class SqliteSandbox:
    """A file with the Mac sidecar's `items` table (hosts/mac/db.py migration 1)."""

    def __init__(self):
        self._folder = tempfile.TemporaryDirectory()
        self.db = Database(os.path.join(self._folder.name, "engine.sqlite"))
        self.db.conn().execute(_ITEMS)

    def put(self, what: str, row: dict, account=None, *, table=None, updated_at=None) -> None:
        source, key_field = _MAC[what]
        body = {key_field: self._pk(what, row), **row}
        account = account or row.get("customerId") or row.get("creator")
        columns = "account_id, tbl, pk, body"
        values = [account, table or source, body[key_field], json.dumps(body, default=_json_value)]
        if updated_at is not None:
            columns += ", updated_at"
            values.append(updated_at)
        marks = ", ".join("?" * len(values))
        self.db.write(lambda conn: conn.execute(f"INSERT OR REPLACE INTO items ({columns}) VALUES ({marks})", values))

    @staticmethod
    def _pk(what: str, row: dict) -> str:
        """The row's own key; without one, its item's id and version."""
        return row.get(_MAC[what][1]) or f"{row[f'{what}Id']}#{int(row['version']):010d}"

    def delete(self, what: str, key: dict, account=None) -> None:
        source, _ = _MAC[what]
        self.db.write(lambda conn: conn.execute("DELETE FROM items WHERE account_id = ? AND tbl = ? AND pk = ?",
                                                (account, source, self._pk(what, key))))

    def records(self, **options):
        from encoding_library.adapters.sqlite_records import SqliteRecords

        return SqliteRecords(self.db, **options)

    def close(self) -> None:
        self.db.close()
        self._folder.cleanup()
