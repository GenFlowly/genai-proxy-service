"""RecordStore over a host's item store in SQLite: one table of JSON rows,
each (account, source table, key, body), the body in the cloud tables'
attribute names (the Mac sidecar's `items`).

A partition is the account column, and every statement names it: a row of
another account is never read. Whatever the account holds is its own to
index and to see, a copy of an item shared with it included.

A message's key is its id. An instruction's or part's row is one version and
its key starts with `<item id>#`.

Documents and results are composed as the cloud's are (adapters._documents).
With `unanswered`, a user's message that no reply answers is a document too,
under its own id. It is gone as soon as a reply is there: the host then ingests
the reply and deletes this one.

A row without `updatedAt` takes the store's own write time, so its version
still grows when it is rewritten.

Never writes.
"""
import json
import re
from dataclasses import dataclass
from typing import Any, Callable, Iterable, Iterator, Optional, Sequence

from encoding_library.adapters import _documents as documents
from encoding_library.adapters._documents import KIND_CONVERSATION, KIND_INSTRUCTION, KIND_MEMORY, KINDS
from encoding_library.adapters.sqlite_db import SqliteDatabase
from encoding_library.core import metrics
from encoding_library.core.types import Doc, Hit, Item

ADAPTER = "sqlite_records"
_IDENTIFIER = re.compile(r"^[A-Za-z_][A-Za-z0-9_]*$")


@dataclass(frozen=True)
class SqliteTables:
    """The item table, its columns, and the source table names its rows carry."""
    items: str = "items"
    account_column: str = "account_id"
    table_column: str = "tbl"
    key_column: str = "pk"
    body_column: str = "body"
    updated_column: Optional[str] = "updated_at"
    conversations: str = "Conversation"
    messages: str = "Message"
    memories: str = "CustomerMemory"
    instructions: tuple[str, ...] = ("Instructions",)
    parts: tuple[str, ...] = ("Parts", "CustomerParts")


def _identifier(name: str) -> str:
    if not isinstance(name, str) or not _IDENTIFIER.match(name):
        raise ValueError("a table or column name must be an identifier")
    return name


def _usable(value) -> bool:
    return isinstance(value, str) and bool(value)


def _merged(row: dict) -> dict:
    """A versioned row with its snapshot's fields over its own."""
    snapshot = row.get("snapshot")
    return {**row, **snapshot} if isinstance(snapshot, dict) else row


def _instruction_row(row: dict) -> dict:
    body = _merged(row)
    out = dict(body)
    out["instructionId"] = body.get("instructionId") or body.get("id")
    if not isinstance(body.get("instructions"), str) or not body.get("instructions"):
        out["instructions"] = body.get("text") if isinstance(body.get("text"), str) else ""
    return out


def _part_row(row: dict) -> dict:
    body = _merged(row)
    return {**body, "partId": body.get("partId") or body.get("id")}


def _answers(row: Optional[dict]) -> bool:
    return (row is not None and _usable(row.get("previousMessageId")) and row.get("role") == documents.ROLE_ASSISTANT
            and not documents.deleted(row))


class SqliteRecords:
    def __init__(self, db: SqliteDatabase, *, tables: SqliteTables = SqliteTables(), kinds: Iterable[str] = KINDS,
                 passthrough_kinds: Iterable[str] = (), unanswered: bool = False):
        """`kinds` are served from the item table. A hit of a kind in
        `passthrough_kinds` (one with no row there) is returned as it is when
        its partition is allowed; a hit of any other kind is dropped."""
        self._db = db
        self._tables = tables
        self._unanswered = unanswered
        self._kinds = frozenset(kinds)
        unknown = sorted(self._kinds - set(KINDS))
        if unknown:
            raise ValueError(f"unknown kinds: {', '.join(unknown)}")
        self._passthrough = frozenset(passthrough_kinds) - self._kinds
        items, account, table, key, body = (_identifier(n) for n in (
            tables.items, tables.account_column, tables.table_column, tables.key_column, tables.body_column))
        columns = body if tables.updated_column is None else f"{body}, {_identifier(tables.updated_column)}"
        scope = f"FROM {items} WHERE {account} = ? AND {table} = ?"
        self._select_one = f"SELECT {columns} {scope} AND {key} = ?"
        self._select_all = f"SELECT {columns} {scope} ORDER BY {key}"
        self._select_replies = f"SELECT {columns} {scope} AND json_extract({body}, '$.previousMessageId') = ?"
        self._select_range = f"SELECT {columns} {scope} AND {key} >= ? AND {key} < ? ORDER BY {key}"

    # --- the port --------------------------------------------------------------
    def load(self, partition: str, kind: str, key: str, parent: Optional[str] = None) -> Optional[Doc]:
        with metrics.adapter_call(ADAPTER, "load"):
            return self._load(partition, kind, key, parent)

    def exists(self, partition: str, kind: str, key: str, version: Optional[int] = None,
               parent: Optional[str] = None) -> bool:
        with metrics.adapter_call(ADAPTER, "exists"):
            if kind not in self._kinds:
                return True
            doc = self._read(partition, kind, key)
            return doc is not None and (version is None or doc.version == version)

    def hydrate(self, partitions: Sequence[str], hits: Sequence[Hit]) -> list[Item]:
        with metrics.adapter_call(ADAPTER, "hydrate"):
            allowed = {p for p in partitions if _usable(p)}
            rows: dict[tuple, Optional[dict]] = {}
            items = []
            for hit in hits:
                if hit.ref.partition not in allowed or not _usable(hit.ref.key):
                    continue
                item = self._item(hit, rows)
                if item is not None:
                    items.append(item)
            return items

    # --- beside the port -------------------------------------------------------
    def iter_docs(self, partition: str, kind: str, *, failed: Optional[Callable[[Exception], None]] = None) -> Iterator[Doc]:
        """Every document of a kind the partition has now. A row that no document can be made of ends it, or with
        `failed` is told there and passed over. The rows are read as they are asked for: nothing may be written on this
        thread's connection before the last one, since SQLite refuses a write below an older read."""
        metrics.count(metrics.ADAPTER_CALLS, adapter=ADAPTER, operation="iter")
        try:
            yield from self._docs(partition, kind, failed)
        except Exception as e:
            metrics.count(metrics.ADAPTER_ERRORS, adapter=ADAPTER, operation="iter", code=type(e).__name__)
            raise

    def iter_keys(self, partition: str, kind: str) -> Iterator[tuple[str, int]]:
        """(key, version) of every document `load` would return for the partition."""
        for doc in self.iter_docs(partition, kind):
            yield doc.key, doc.version

    # --- documents -------------------------------------------------------------
    def _load(self, partition, kind, key, parent) -> Optional[Doc]:
        doc = self._read(partition, kind, key)
        return doc if doc is not None and (parent is None or doc.parent == parent) else None

    def _read(self, partition, kind, key) -> Optional[Doc]:
        if kind not in self._kinds or not _usable(partition) or not _usable(key):
            return None
        tables = self._tables
        if kind == KIND_CONVERSATION:
            message = self._one(partition, tables.messages, key)
            if message is None:
                return None
            if self._unanswered and message.get("role") == documents.ROLE_USER:
                return None if self._answered(partition, key) else self._question(partition, message)
            return self._exchange(partition, message)
        if kind == KIND_MEMORY:
            return documents.memory_doc(partition, self._one(partition, tables.memories, key))
        if kind == KIND_INSTRUCTION:
            return documents.instruction_doc(partition, self._latest(partition, kind, key).get(key))
        return documents.part_doc(partition, self._latest(partition, kind, key).get(key))

    def _exchange(self, partition: str, assistant: dict, conversation: Optional[dict] = None) -> Optional[Doc]:
        tables = self._tables
        conversation_id = assistant.get("conversationId")
        if not _usable(conversation_id):
            return None
        if conversation is None:
            conversation = self._one(partition, tables.conversations, conversation_id)
        previous = assistant.get("previousMessageId")
        user = self._one(partition, tables.messages, previous) if _usable(previous) else None
        return documents.conversation_doc(partition, conversation, assistant, user)

    def _question(self, partition: str, message: dict, conversation: Optional[dict] = None) -> Optional[Doc]:
        conversation_id = message.get("conversationId")
        if conversation is None and _usable(conversation_id):
            conversation = self._one(partition, self._tables.conversations, conversation_id)
        return documents.question_doc(partition, conversation, message)

    def _answered(self, partition: str, message_id: str) -> bool:
        rows = self._db.conn().execute(self._select_replies, (partition, self._tables.messages, message_id)).fetchall()
        return any(_answers(row) for row in map(self._decode, rows))

    def _docs(self, partition: str, kind: str, failed: Optional[Callable[[Exception], None]] = None) -> Iterator[Doc]:
        if kind not in self._kinds or not _usable(partition):
            return

        def made(make, *given) -> Optional[Doc]:
            try:
                doc = make(*given)
                return doc if doc is not None and _usable(doc.key) else None
            except Exception as e:
                if failed is None:
                    raise
                failed(e)
                return None

        tables = self._tables
        if kind == KIND_CONVERSATION:
            conversations: dict[str, Optional[dict]] = {}
            answered = {message["previousMessageId"] for message in self._all(partition, tables.messages)
                        if _answers(message)} if self._unanswered else set()

            def of_message(message: dict) -> Optional[Doc]:
                conversation_id = message.get("conversationId")
                if not _usable(conversation_id):
                    return None
                if conversation_id not in conversations:
                    conversations[conversation_id] = self._one(partition, tables.conversations, conversation_id)
                if conversations[conversation_id] is None:
                    return None
                if not self._unanswered or message.get("role") != documents.ROLE_USER:
                    return self._exchange(partition, message, conversations[conversation_id])
                if message.get("messageId") in answered:
                    return None
                return self._question(partition, message, conversations[conversation_id])

            for message in self._all(partition, tables.messages):
                doc = made(of_message, message)
                if doc is not None:
                    yield doc
        elif kind == KIND_MEMORY:
            for row in self._all(partition, tables.memories):
                doc = made(documents.memory_doc, partition, row)
                if doc is not None:
                    yield doc
        else:
            build = documents.instruction_doc if kind == KIND_INSTRUCTION else documents.part_doc
            for row in self._latest(partition, kind).values():
                doc = made(build, partition, row)
                if doc is not None:
                    yield doc

    def _latest(self, partition: str, kind: str, item_id: Optional[str] = None) -> dict[str, dict]:
        """The newest version's row, by item id, of every instruction or part
        the partition holds, or of the one named. A deleted version does not
        count: the one before it stands."""
        tables = self._tables
        sources, shape, id_attribute = ((tables.instructions, _instruction_row, "instructionId") if kind == KIND_INSTRUCTION
                                        else (tables.parts, _part_row, "partId"))
        latest: dict[str, dict] = {}
        for table in sources:
            for raw in self._all(partition, table, item_id):
                row = shape(raw)
                found = row.get(id_attribute)
                if not _usable(found) or documents.deleted(row):
                    continue
                version = documents.as_int(row.get("version"), 0)
                if found not in latest or version >= documents.as_int(latest[found].get("version"), 0):
                    latest[found] = row
        return latest

    # --- results ---------------------------------------------------------------
    def _item(self, hit: Hit, rows: dict[tuple, Any]) -> Optional[Item]:
        partition, kind, key = hit.ref.partition, hit.ref.kind, hit.ref.key
        if kind in self._passthrough:
            return documents.passthrough_item(hit)
        if kind not in self._kinds:
            return None
        tables = self._tables
        if kind == KIND_CONVERSATION:
            parent = documents.conversation_parent(hit)
            if parent is None:
                parent = (self._cached(rows, partition, tables.messages, key) or {}).get("conversationId")
            if not _usable(parent):
                return None
            return documents.conversation_item(hit, self._cached(rows, partition, tables.conversations, parent))
        if kind == KIND_MEMORY:
            return documents.memory_item(hit, self._cached(rows, partition, tables.memories, key))
        latest = (partition, kind, key, "latest")
        if latest not in rows:
            rows[latest] = self._latest(partition, kind, key).get(key)
        row = rows[latest]
        return documents.instruction_item(hit, row) if kind == KIND_INSTRUCTION else documents.part_item(hit, row)

    def _cached(self, rows: dict[tuple, Any], partition: str, table: str, key: str) -> Optional[dict]:
        if (partition, table, key) not in rows:
            rows[(partition, table, key)] = self._one(partition, table, key)
        return rows[(partition, table, key)]

    # --- reads -----------------------------------------------------------------
    def _decode(self, record) -> Optional[dict]:
        try:
            row = json.loads(record[0])
        except (TypeError, ValueError):
            return None
        if not isinstance(row, dict):
            return None
        if not row.get("updatedAt") and len(record) > 1 and isinstance(record[1], int):
            row["updatedAt"] = record[1]
        return row

    def _one(self, partition: str, table: str, key: str) -> Optional[dict]:
        record = self._db.conn().execute(self._select_one, (partition, table, key)).fetchone()
        return self._decode(record) if record is not None else None

    def _all(self, partition: str, table: str, item_id: Optional[str] = None) -> Iterator[dict]:
        """The table's rows, or one versioned item's: `$` is the character after `#`."""
        statement, bounds = ((self._select_all, ()) if item_id is None
                             else (self._select_range, (f"{item_id}#", f"{item_id}$")))
        cursor = self._db.conn().execute(statement, (partition, table, *bounds))
        try:
            for record in cursor:
                row = self._decode(record)
                if row is not None:
                    yield row
        finally:
            # An open one would keep the file from being written anew (VACUUM).
            cursor.close()
