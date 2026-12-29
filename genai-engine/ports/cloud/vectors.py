"""Vectors in the customer's Zilliz (BYOK): the shared `{type}_{model}`
collections (encoding_library.utils.vector_db), each row under the customer's
partition key.

A part's rows live in the instructions collections, as the library's
PartProcessor writes them, and the row says which of the two it is: a part's
`instruction_key` is empty and its `part_key`, a dynamic field, names the part.
A `parts_{model}` collection is an earlier one: its rows are still found and
deleted, and moved to another model, but none is made.

A collection the engine creates describes itself as the library's
collections do (model_type, model_name, dim) plus the model's
`model_revision` and the chunker's `chunk_params` (graph.embedder.index_params).
Vectors of one model at one revision compare with each other however their
texts were cut, so a collection takes them whoever made it, the encoding
pipeline too: no text is paid for again because of its chunks. Rows of another
revision or of another size are refused (CollectionStale). Rows come from the
re-embed (ports.cloud.reembed), which brings whole items, and from the Mac's
push (hosts/cloud/routes/vectors.py), which is cut by the row: an item's
chunks can come in several calls, the last one before the first, and any call
twice. An item's first chunk replaces the item's earlier text, whoever wrote
it, so an item embedded on both sides is stored once; a later chunk replaces
what it shows to be of an earlier text (ZillizVectors._outdated).

Every writer names a chunk alike: row_id. Rows of before have other names, and
are read, replaced and deleted as any other (chunk_number).

pymilvus and boto3 are imported on first use, and the shared collections'
naming and customer filter are spelled here exactly as
encoding_library.utils.vector_db spells them (that module needs boto3 to
load): this module loads and is tested on a Mac too.
"""
import hashlib
import json
import logging
import re
import time
from typing import Optional

logger = logging.getLogger(__name__)

# encoding_library.utils.vector_db's shared-collection conventions, byte for byte: the platform
# cluster's tenant guard accepts only a filter that starts with customer_filter(customer_id).
CUSTOMER_ID_FIELD = "customer_id"
CUSTOMER_ID_MAX_LENGTH = 64
KNOWN_TYPE_TOKENS = ("email", "notes", "memory", "conversation", "instructions", "parts")

INSTRUCTIONS = "instructions"
PARTS = "parts"
# In front of a part's key in its rows' ids (encoding_library's PartProcessor): a part and an
# instruction must never share an id (row_id).
PART_ID_PREFIX = "part:"

# The cloud's data types and the field that groups a type's chunks into one item.
GROUP_FIELDS = {"conversation": "conversation_key", "notes": "note_key", "memory": "memory_key",
                "instructions": "instruction_key", "parts": "part_key"}
# What a field holds, in bytes: Milvus refuses a row with a longer value.
MAX_TEXT_BYTES = 65535
MAX_TITLE_BYTES = 512
MAX_KEY_BYTES = 256
MAX_CLIENT_BYTES = 100
MAX_CREATED_AT_BYTES = 64
DEFAULT_CLIENT = "MAC_APP"
# A Milvus `in [...]` list a delete carries at most: that many of the longest keys stay under the
# tenant guard's limit for an expression.
DELETE_KEYS_PER_CALL = 200
# When a row was written, in microseconds: a dynamic field that only the engine's rows have.
WRITTEN_AT = "written_at"
# What a re-embed made a row from (ports.cloud.reembed): a dynamic field that no other writer's rows have.
MOVED_FROM = "moved_from"


class CollectionStale(Exception):
    """The collection holds vectors these don't compare with: of another model revision, or of another size."""

    def __init__(self, collection: str, found: Optional[dict]):
        super().__init__(f"{collection} holds vectors of another revision or size")
        self.collection = collection
        self.found = found or {}


def escape_filter_value(value: str) -> str:
    return value.replace("\\", "\\\\").replace('"', '\\"')


def customer_filter(customer_id: str, extra: Optional[str] = None) -> str:
    base = f'{CUSTOMER_ID_FIELD} == "{escape_filter_value(customer_id)}"'
    return f"{base} and ({extra})" if extra else base


_NUMBERED_ID = re.compile(r".+[_#]([0-9]+)", re.DOTALL)


def row_id(customer_id: str, key: str, number: int) -> str:
    """The id of an item's chunk, `<hash of the customer>:{key}_{number}`, as encoding_library.utils.vector_db
    spells it. Milvus deletes by id within a partition, and customers share partitions, so an id names its
    customer. A key too long for an id stands in it as its hash; the row's key field has it whole."""
    owner = hashlib.sha256(customer_id.encode()).hexdigest()[:16]
    whole = f"{owner}:{key}_{number}"
    return whole if len(whole.encode()) <= MAX_KEY_BYTES else f"{owner}:{hashlib.sha256(key.encode()).hexdigest()[:32]}_{number}"


def chunk_number(stored_id: str, key: str) -> int:
    """The number in a stored id: row_id's, or `{key}_{number}` or `…{key}#{number}` of before."""
    found = None if stored_id == key else _NUMBERED_ID.fullmatch(stored_id)
    return int(found[1]) if found else 0


def fit(value, max_bytes: int) -> str:
    """The value as text, cut to what a field holds."""
    encoded = str(value or "").encode()
    return encoded[:max_bytes].decode(errors="ignore")


def shared_collection_name(type_token: str, model_name: str) -> str:
    return f"{type_token}_{model_name.replace('-', '_')}"


def collection_data_type(name: str) -> Optional[str]:
    token = name.split("_", 1)[0]
    return token if token in KNOWN_TYPE_TOKENS else None


def collection_type_of(data_type: str) -> str:
    """The type of the collections a data type's rows are written to."""
    return INSTRUCTIONS if data_type == PARTS else data_type


def data_types_in(collection_type: Optional[str]) -> tuple[str, ...]:
    """The data types whose rows a collection of this type can hold."""
    if collection_type is None:
        return ()
    return (INSTRUCTIONS, PARTS) if collection_type == INSTRUCTIONS else (collection_type,)


def rows_of(collection_type: str, data_type: str) -> Optional[str]:
    """The condition that picks a data type's rows out of a collection; None where every row is one.
    It asks `instruction_key`, which each row there has: a condition on `part_key` is never met by a
    row without that field, not even a negated one."""
    if collection_type != INSTRUCTIONS:
        return None
    return 'instruction_key == ""' if data_type == PARTS else 'instruction_key != ""'


def row_data_type(collection_type: str, row: dict) -> str:
    """What a row is, by the row itself."""
    return PARTS if collection_type == INSTRUCTIONS and row.get("part_key") else collection_type


def _data_type():
    from pymilvus import DataType
    return DataType


def model_parts(model: str) -> tuple[str, str]:
    """(model_type, model_name) of an account model id ('voyage/voyage-4-large')."""
    from graph.embedder import split_model_id

    parts = split_model_id(model)
    if parts is None:
        raise ValueError(f"{model!r} is not an account embedding model")
    return parts


def collection_description(model_type: str, model_name: str, dim: int, model_revision: Optional[str],
                           chunk_params: Optional[dict]) -> str:
    from encoding_library.utils.model_registry import build_collection_description

    meta = json.loads(build_collection_description(model_type, model_name, dim))
    meta["model_revision"] = model_revision
    meta["chunk_params"] = dict(chunk_params or {})
    return json.dumps(meta, sort_keys=True)


def parse_description(description: Optional[str]) -> Optional[dict]:
    from encoding_library.utils.model_registry import parse_collection_description

    return parse_collection_description(description)


def collection_takes(meta: Optional[dict], model_revision: Optional[str], dim: int) -> bool:
    """Whether vectors of this revision and size compare with those of the
    model's collection. One that names no revision (the encoding pipeline's)
    holds a vendor's model, which has none."""
    meta = meta or {}
    return meta.get("model_revision") == model_revision and meta.get("dim", dim) == dim


def schema_for(client, type_token: str, dim: int, description: str):
    """The type's schema and index, as encoding_library's processors and
    routes/notes.py make them (kept in step by hand): the common fields, the
    type's group key, and an instruction's version and category."""
    DataType = _data_type()
    schema = client.create_schema(auto_id=False, enable_dynamic_field=True, description=description)
    schema.add_field(field_name="id", datatype=DataType.VARCHAR, max_length=MAX_KEY_BYTES, is_primary=True)
    schema.add_field(field_name="vector", datatype=DataType.FLOAT_VECTOR, dim=dim)
    schema.add_field(field_name="note_value", datatype=DataType.VARCHAR, max_length=MAX_TEXT_BYTES)
    schema.add_field(field_name="title", datatype=DataType.VARCHAR, max_length=MAX_TITLE_BYTES)
    schema.add_field(field_name=GROUP_FIELDS[type_token], datatype=DataType.VARCHAR, max_length=MAX_KEY_BYTES)
    if type_token == "conversation":
        schema.add_field(field_name="message_key", datatype=DataType.VARCHAR, max_length=MAX_KEY_BYTES)
    if type_token == INSTRUCTIONS:
        schema.add_field(field_name="version", datatype=DataType.INT64)
        schema.add_field(field_name="category", datatype=DataType.VARCHAR, max_length=MAX_KEY_BYTES)
    schema.add_field(field_name="client", datatype=DataType.VARCHAR, max_length=MAX_CLIENT_BYTES)
    schema.add_field(field_name="created_at", datatype=DataType.VARCHAR, max_length=MAX_CREATED_AT_BYTES)
    schema.add_field(field_name=CUSTOMER_ID_FIELD, datatype=DataType.VARCHAR, max_length=CUSTOMER_ID_MAX_LENGTH,
                     is_partition_key=True)
    index_params = client.prepare_index_params()
    index_params.add_index(field_name="vector", index_type="AUTOINDEX", metric_type="COSINE")
    return schema, index_params


def record_for(type_token: str, row: dict, account_id: str) -> dict:
    """A port row ({item_id, chunk, text, metadata, vector}) as the type's Milvus row."""
    meta = row.get("metadata") or {}
    item = str(row["item_id"])[:MAX_KEY_BYTES]
    created = meta.get("createdAt") or row.get("created_at")
    record = {
        "id": row_id(account_id, f"{PART_ID_PREFIX}{item}" if type_token == PARTS else item, row["chunk"]),
        CUSTOMER_ID_FIELD: account_id[:CUSTOMER_ID_MAX_LENGTH],
        "vector": row["vector"],
        "note_value": fit(row.get("text"), MAX_TEXT_BYTES),
        "title": fit(meta.get("title"), MAX_TITLE_BYTES),
        GROUP_FIELDS[type_token]: item,
        "client": fit(meta.get("client") or DEFAULT_CLIENT, MAX_CLIENT_BYTES),
        "created_at": fit(created or time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()), MAX_CREATED_AT_BYTES),
    }
    if type_token == "conversation":
        # A message's chunks group under their conversation; the message is the key the Mac and the web share.
        record["conversation_key"] = str(meta.get("parent") or item)[:MAX_KEY_BYTES]
        record["message_key"] = item
    if type_token in (INSTRUCTIONS, PARTS):
        try:
            record["version"] = int(meta.get("version") or 0)
        except (TypeError, ValueError):
            record["version"] = 0
        record["category"] = fit(meta.get("category"), MAX_KEY_BYTES)
    if type_token == PARTS:
        record["instruction_key"] = ""
    return record


def item_field(type_token: str) -> str:
    """The field that names a type's item: a conversation's rows are per message, as both hosts write them."""
    return "message_key" if type_token == "conversation" else GROUP_FIELDS[type_token]


def deleted_count(result) -> int:
    """How many rows a delete took: pymilvus answers with the count or, where the server names them,
    with the rows' keys."""
    return int(result.get("delete_count", 0)) if hasattr(result, "get") else len(result or ())


def keyed_filter(account_id: str, field: str, keys: list[str]) -> str:
    """The account's rows of these items. An empty key names no item: it is what the parts have for
    `instruction_key`, all of them."""
    if not all(str(k) for k in keys):
        raise ValueError("an item's key is empty")
    quoted = ", ".join(f'"{escape_filter_value(str(k))}"' for k in keys)
    return customer_filter(account_id, f"{field} in [{quoted}]")


class ZillizVectors:
    """The VectorPort on the customer's Zilliz. `client_for(account_id)` is
    the library's get_milvus_client unless a test hands in its own."""

    def __init__(self, client_for=None):
        self._client_for = client_for

    def _client(self, account_id):
        if self._client_for is not None:
            return self._client_for(account_id)
        from encoding_library.utils.vector_db import get_milvus_client

        from graph import vector_db_endpoints

        vector_db_endpoints.install()
        return get_milvus_client(account_id)

    def collections(self, account_id: str) -> list[dict]:
        """Every shared collection on the customer's cluster: {name, type, model_type, model_name, meta}."""
        from encoding_library.utils.model_registry import resolve_model

        client = self._client(account_id)
        out = []
        for name in client.list_collections():
            data_type = collection_data_type(name)
            if data_type is None:
                continue
            meta = None
            try:
                meta = parse_description(client.describe_collection(name).get("description"))
            except Exception as e:
                logger.warning("Could not read metadata for collection '%s': %s", name, e)
            model_type, model_name = resolve_model((meta or {}).get("model_type"), (meta or {}).get("model_name"))
            out.append({"name": name, "type": data_type, "model_type": model_type, "model_name": model_name, "meta": meta or {}})
        return out

    def ensure_collection(self, client, type_token: str, model: str, dim: int, model_revision: Optional[str],
                          chunk_params: Optional[dict]) -> str:
        """The collection the type's rows go to for the model, created with its metadata when
        missing; CollectionStale when it exists and doesn't take them."""
        model_type, model_name = model_parts(model)
        type_token = collection_type_of(type_token)
        name = shared_collection_name(type_token, model_name)
        description = collection_description(model_type, model_name, dim, model_revision, chunk_params)
        if client.has_collection(name):
            meta = parse_description(client.describe_collection(name).get("description"))
            if not collection_takes(meta, model_revision, dim):
                raise CollectionStale(name, meta)
            return name
        schema, index_params = schema_for(client, type_token, dim, description)
        try:
            client.create_collection(collection_name=name, schema=schema, index_params=index_params)
            logger.info("Created collection '%s' (dim=%d, revision=%s)", name, dim, model_revision)
        except Exception:
            # Lost a creation race (another push, the re-embed): the collection is there now.
            if not client.has_collection(name):
                raise
        return name

    def upsert(self, model, rows, *, model_revision=None, chunk_params=None, account_id: Optional[str] = None,
               moved_from: Optional[str] = None):
        """Rows grouped by their data_type into the model's collections. A row
        replaces the one of its own id, and the call what it shows to be of
        an earlier text (_outdated); a part's first chunk also replaces its
        rows in the `parts_…` collections. `moved_from` is a re-embed's mark."""
        if not rows:
            return 0
        if not account_id:
            account_id = rows[0]["account_id"]
        client = self._client(account_id)
        by_type: dict[str, list[dict]] = {}
        for row in rows:
            if row.get("data_type") not in GROUP_FIELDS:
                raise ValueError(f"{row.get('data_type')!r} is not a cloud data type")
            by_type.setdefault(row["data_type"], []).append(row)
        written = 0
        for type_token, typed in by_type.items():
            dim = len(typed[0]["vector"])
            name = self.ensure_collection(client, type_token, model, dim, model_revision, chunk_params)
            records = [record_for(type_token, r, account_id) for r in typed]
            now = time.time_ns() // 1000
            coming: dict[str, dict[int, dict]] = {}
            for r, record in zip(typed, records):
                record[WRITTEN_AT] = now
                if moved_from:
                    record[MOVED_FROM] = moved_from
                coming.setdefault(record[item_field(type_token)], {})[r["chunk"]] = record
            ends = {record[item_field(type_token)]: r["chunks"] for r, record in zip(typed, records) if r.get("chunks")}
            # The rows' own ids too: an insert never replaces, Milvus would hold two rows of one id.
            self._delete_keys(client, name, account_id, "id", {record["id"] for record in records}
                              | self._outdated(client, name, account_id, type_token, coming, ends))
            result = client.insert(collection_name=name, data=records)
            written += int((result or {}).get("insert_count", len(typed)))
            firsts = [item for item, chunks in coming.items() if 0 in chunks]
            if type_token == PARTS and firsts:
                for earlier in client.list_collections():
                    if collection_data_type(earlier) == PARTS:
                        self._delete_items(client, earlier, account_id, PARTS, firsts)
        return written

    @staticmethod
    def _outdated(client, collection: str, account_id: str, data_type: str, coming: dict[str, dict[int, dict]],
                  ends: dict[str, int]) -> set[str]:
        """The ids of the stored rows that a call's records (`coming`, by item and chunk number) replace or
        show to be of an earlier text of their items.

        A version says that two texts differ, never which one is newer: the Mac numbers its offline edits
        itself and keeps that number when the server gives another, so its next text can come with a lower
        one, or with the same; a message has none. Rows of another version, and those the engine didn't
        write, whose text was cut elsewhere, go when the item's first chunk comes. Of the others these go:

        - the row of a chunk that comes;
        - when its text is another one, what was written no later than it: a text's rows are all written
          after those of the text before;
        - with the first chunk, a row that came with the stored first chunk and not now: a call that comes
          again has all the rows it had;
        - a chunk past the end of the text, where the call says how many it has (`ends`, by item).

        Any other row can be of the same text, from another call, and stays."""
        field = item_field(data_type)
        stored: dict[str, list[dict]] = {}
        for row in client.query(collection_name=collection, filter=keyed_filter(account_id, field, sorted(coming)),
                                output_fields=["id", field, "note_value", "version", WRITTEN_AT], consistency_level="Strong"):
            stored.setdefault(row[field], []).append({**row, "chunk": chunk_number(row["id"], row[field])})
        gone = set()
        for item, rows in stored.items():
            here = coming[item]
            version = next(iter(here.values())).get("version")
            same, others = [], []
            for row in rows:
                (same if row.get(WRITTEN_AT) and row.get("version") == version else others).append(row)
            replaced = max((row[WRITTEN_AT] for row in same
                            if row["chunk"] in here and row["note_value"] != here[row["chunk"]]["note_value"]), default=-1)
            gone.update(row["id"] for row in same if row["chunk"] in here or row[WRITTEN_AT] <= replaced
                        or row["chunk"] >= ends.get(item, row["chunk"] + 1))
            if 0 in here:
                with_first = {row[WRITTEN_AT] for row in same if row["chunk"] == 0}
                gone.update(row["id"] for row in same if row[WRITTEN_AT] in with_first)
                gone.update(row["id"] for row in others)
        return gone

    @classmethod
    def _delete_items(cls, client, collection: str, account_id: str, data_type: str, items) -> int:
        """The rows of a data type's items in one collection; how many went."""
        return cls._delete_keys(client, collection, account_id, item_field(data_type), items)

    @staticmethod
    def _delete_keys(client, collection: str, account_id: str, field: str, values) -> int:
        keys = sorted({str(v) for v in values})
        removed = 0
        for start in range(0, len(keys), DELETE_KEYS_PER_CALL):
            removed += deleted_count(client.delete(
                collection_name=collection, filter=keyed_filter(account_id, field, keys[start:start + DELETE_KEYS_PER_CALL])))
        return removed

    def search(self, model, vector, *, account_id, top_k=10, data_types=None, item_ids=None,
               exclude_item_ids=None, min_score=None):
        client = self._client(account_id)
        hits = client.search(collection_name=model, data=[vector], limit=top_k,
                             filter=customer_filter(account_id), output_fields=["*"])
        out = []
        for hit in (hits[0] if hits else []):
            entity = dict(hit.get("entity") or {})
            entity.pop("vector", None)
            score = float(hit.get("distance", 0.0))
            if min_score is not None and score < min_score:
                continue
            out.append({**entity, "score": score})
        return out

    def delete(self, model, *, account_id, item_ids=None, data_type: Optional[str] = None):
        """An account's rows: of `item_ids`, in every model's collections, for a re-embed would bring back what
        stays in another's; or without them all rows of the model's own. Across every type, or `data_type`'s."""
        client = self._client(account_id)
        _, model_name = model_parts(model)
        removed = 0
        for collection in self.collections(account_id):
            if item_ids is None and collection["model_name"] != model_name:
                continue
            for held in data_types_in(collection["type"]):
                if (data_type and held != data_type) or (item_ids is not None and held not in GROUP_FIELDS):
                    continue
                if item_ids is None:
                    removed += deleted_count(client.delete(
                        collection_name=collection["name"], filter=customer_filter(account_id, rows_of(collection["type"], held))))
                else:
                    removed += self._delete_items(client, collection["name"], account_id, held, item_ids)
        return removed

    def count(self, model, *, account_id):
        raise NotImplementedError("not needed in the cloud")
