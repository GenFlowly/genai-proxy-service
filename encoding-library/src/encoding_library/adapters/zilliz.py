"""Vectors in a customer's Zilliz/Milvus cluster: the shared `{type}_{model}`
collections the ingestion Lambdas write, every row under its customer's
partition key.

The host resolves a partition's cluster (`client_for`); nothing here reads an
endpoint, a token or a table. Collection names, the tenant filter, the
schemas and the rows are spelled as encoding_library.utils.vector_db and
encoding_library.processors spell them (those modules need boto3 and pydantic
to load, so the spelling is repeated here and the tests hold the two equal):
a platform cluster's tenant guard accepts only a filter that starts with
customer_filter(partition), and a row written here is the row a Lambda
writes for the same chunk.

Every read, write and delete carries the partition's filter; a call without
a partition is refused before it reaches the cluster.

An upsert deletes the items' earlier chunks and then inserts. Milvus has no
transaction across the two: a failure between them leaves those items without
vectors until the write is repeated, and an insert does not replace a row
with the same id, so the delete always comes first.

Milvus deletes by id, and the filter only finds the ids: a delete removes
every row of the same id in the same physical partition (of 16), another
customer's too. So a row's id carries its customer (chunk_id, the Lambdas'
row_id), and two customers' rows never share one.

A part's rows lie among the instructions' (a cluster that takes five
collections has no room for a sixth): the instruction's key field is empty in
them, and `part_key`, a dynamic field, names the part. The row says which kind
it is, so every call on one of the two kinds asks for its own rows only. The
`parts_{model}` collections of before are read and emptied, and never made.

The rows written before that rule have ids without the customer
(split_chunk_id lists the forms). They are read, counted, replaced and deleted
as any other, and each upsert leaves its items in the new form only. Until
then the danger stays for them, on a cluster several customers share and for a
key two of them hold: deleting or saving one's item can remove the other's
vectors (their texts stay). No filter avoids it, one that names the ids and
the customer included; an insert is the one write that never removes a row.
Milvus's own upsert removes the id in every physical partition: it is not used
here, nor may it be on these collections.

Until an item is saved again, one chunk may be stored in two forms. It is
answered once, with its nearest vector, so an answer may then be shorter than
top_k; count() counts rows.

A collection's description records the model, its dimensions, its revision
and the chunk parameters of the write that created it. A later write with
another revision or chunking is counted (COLLECTION_PARAM_MISMATCH) and
stored. A collection a Lambda created records neither, which is no mismatch.

Production's rows record no scope, and only a conversation's record a parent.
A search filtered on a field its kind does not record leaves that filter out
and answers UNRECORDED_OVERFETCH times top_k candidates for the caller to
check (core.index.vectors.VectorIndex.search); the partition, the kinds and
the keys are never left out.

Every request has a time limit, with the repetitions a client makes of it. A
read ends by the deadline there is (core.net.time_limit); what a write takes
goes on past it for no longer than one request may, in all. TimeoutError when
no time is left. The first write of a kind and model makes its collection,
index and all: a request of its own limit, since one cut in between leaves a
collection that cannot be loaded.

delete() reaches the collections of the registered kinds, on the cluster
client_for answers. Deleting a partition whole also empties the `notes_...`
collections of it: notes are gone (UA-877), and nothing else here touches what
was stored of them. Vectors under another token (`email_...`), or on a second
cluster that also holds the partition's rows, are the host's to remove.
"""
import hashlib
import itertools
import json
import logging
import re
import time
from contextlib import contextmanager
from dataclasses import dataclass, field
from types import MappingProxyType
from typing import Any, Callable, Iterator, Mapping, NamedTuple, Optional, Sequence

from encoding_library.core import metrics
from encoding_library.core.config import RagConfig
from encoding_library.core.index.vectors import CurrentText, nearness
from encoding_library.core.net.time_limit import seconds_for, time_limit
from encoding_library.core.registry import ModelSpec, split_model_id
from encoding_library.core.types import ChunkRef, CollectionInfo, VectorHit, VectorRow

logger = logging.getLogger(__name__)

ADAPTER = "zilliz"
MISMATCH_REVISION = "revision"
MISMATCH_CHUNK_PARAMS = "chunk_params"

CUSTOMER_ID_FIELD = "customer_id"
CUSTOMER_ID_MAX_LENGTH = 64
ID_FIELD = "id"
VECTOR_FIELD = "vector"
TEXT_FIELD = "note_value"
TITLE_FIELD = "title"
CLIENT_FIELD = "client"
CREATED_AT_FIELD = "created_at"
VERSION_FIELD = "version"
# A dynamic field of the rows this adapter writes (VectorRow.made_from).
MADE_FROM_FIELD = "made_from"
METRIC = "COSINE"
INDEX_TYPE = "AUTOINDEX"
DESCRIPTION_VERSION = 1

# Field sizes of the Lambdas' schemas (bytes).
MAX_ID_BYTES = 256
MAX_KEY_BYTES = 256
MAX_TEXT_BYTES = 65535
MAX_TITLE_BYTES = 512
MAX_CLIENT_BYTES = 100
MAX_CREATED_AT_BYTES = 64

# Milvus's own ceiling on a search's `limit`.
MAX_TOP_K = 16384
# How many times top_k a search asks for when its caller must check a filter this store cannot apply.
UNRECORDED_OVERFETCH = 4
DEFAULT_INSERT_BATCH = 200
# Milvus's error code of a collection that exists and is not loaded, which refuses a delete.
NOT_LOADED = 101
DEFAULT_LOAD_WAIT_SECONDS = 30.0
# What a client does without its cluster.
_LOCAL_CALLS = frozenset({"create_schema", "prepare_index_params"})
# The platform cluster's tenant guard refuses a longer filter: about 1,600 keys that are UUIDs. Milvus itself takes far
# more (2.6 answered a filter of 100,000 keys, 3.9M characters; one several times that ran the server out of memory).
DEFAULT_MAX_FILTER_CHARS = 65_536

# The hex digits of a SHA-256 an id carries: 64 bits of the partition's; 128 of a key too long to be in it.
PARTITION_DIGITS = 16
LONG_KEY_DIGITS = 32
_NUMBERED_ID = re.compile(r"(.+)[_#]([0-9]+)", re.DOTALL)


@dataclass(frozen=True)
class ZillizKind:
    """How a library kind lies in its collections.

    `token` starts the collection's name. `key_field` holds the item key.
    `parent_field` and `scope_field` hold
    VectorRow.parent and .scope; a kind without one does not record it, and a
    search filtered on it answers unfiltered candidates. `scope_field` is not
    in the schema: it is written as a dynamic field, and only for a row that
    has a scope. Set it only where every row was written with it: a scoped
    search does not find a row without the field, which is every row the
    Lambdas wrote. `versioned` collections keep VectorRow.version. `extra_fields`
    are VARCHAR fields copied from VectorRow.meta (name -> size).

    `among` is the kind whose collections this kind's rows are written to: with
    that one's schema, its key field empty, and `key_field` a dynamic field.
    `token` then starts the names of the kind's earlier collections, which are
    read and emptied, never made. `id_prefix` stands in front of the key in an
    id: Milvus deletes by id, so two kinds of a collection never share one.
    `pushed_prefix` stands there in the ids of the rows a Mac pushed.
    `shared` says of the other kind that its collections hold such rows.
    """
    token: str
    key_field: str
    parent_field: Optional[str] = None
    scope_field: Optional[str] = None
    versioned: bool = False
    extra_fields: Mapping[str, int] = field(default_factory=dict)
    among: Optional["ZillizKind"] = None
    id_prefix: str = ""
    pushed_prefix: str = ""
    shared: bool = False


_INSTRUCTION = ZillizKind("instructions", "instruction_key", versioned=True, extra_fields={"category": 256},
                          pushed_prefix="instruction:", shared=True)

# The collections production holds, as encoding_library.processors writes them.
DEFAULT_KINDS: Mapping[str, ZillizKind] = MappingProxyType({
    "conversation": ZillizKind("conversation", "message_key", parent_field="conversation_key", pushed_prefix="message:"),
    "memory": ZillizKind("memory", "memory_key", pushed_prefix="memory:"),
    "instruction": _INSTRUCTION,
    "part": ZillizKind("parts", "part_key", versioned=True, among=_INSTRUCTION, id_prefix="part:",
                       pushed_prefix="part:"),
})
# Collections of kinds that are no more: emptied with their partition, and nothing else.
RETIRED_TOKENS = ("notes",)


def escape_filter_value(value: str) -> str:
    return value.replace("\\", "\\\\").replace('"', '\\"')


def customer_filter(partition: str, extra: Optional[str] = None) -> str:
    base = f'{CUSTOMER_ID_FIELD} == "{escape_filter_value(partition)}"'
    return f"{base} and ({extra})" if extra else base


def literal(value: Any) -> str:
    """A value as a Milvus string literal. A raw line break or tab inside a
    literal does not parse, so they are written as escapes."""
    escaped = escape_filter_value(str(value)).replace("\n", "\\n").replace("\r", "\\r").replace("\t", "\\t")
    return f'"{escaped}"'


def in_filter(field_name: str, values: Sequence[Any]) -> str:
    return f"{field_name} in [{', '.join(literal(v) for v in values)}]"


def _named(token: str, model_name: str) -> str:
    return f"{token}_{model_name.replace('-', '_')}"


def collection_name(kind: ZillizKind, model_name: str) -> str:
    """The collection a kind's rows are written to."""
    return _named((kind.among or kind).token, model_name)


class _Place(NamedTuple):
    """Collections that hold rows of a kind: what their names start with, and
    the condition only that kind's rows meet there (None: every row is one)."""
    token: str
    rows: Optional[str]


def _places(kind: ZillizKind) -> list[_Place]:
    """Every place of a kind's rows, the one they are written to first.

    The condition asks the field that each row of the collection has: one on a
    dynamic field is never met by a row without it, not even a negated one."""
    if kind.among is not None:
        return [_Place(kind.among.token, f'{kind.among.key_field} == ""'), _Place(kind.token, None)]
    return [_Place(kind.token, f'{kind.key_field} != ""' if kind.shared else None)]


def _digest(value: str, digits: int) -> str:
    return hashlib.sha256(value.encode("utf-8")).hexdigest()[:digits]


def _owner(partition: str) -> str:
    """What the ids of a partition's rows start with."""
    return _digest(partition, PARTITION_DIGITS) + ":"


def chunk_id(partition: str, key: str, n: int) -> str:
    """`<hash of the partition>:{key}_{n}`. A key that would make it longer
    than an id may be stands in it as its hash; the row's key field has it whole."""
    whole = f"{_owner(partition)}{key}_{n}"
    if len(whole.encode("utf-8")) <= MAX_ID_BYTES:
        return whole
    return f"{_owner(partition)}{_digest(key, LONG_KEY_DIGITS)}_{n}"


def stored_ids(partition: str, kind: ZillizKind, key: str, n: int) -> list[str]:
    """Every id the chunk may be stored under, this adapter's first."""
    return list(dict.fromkeys([chunk_id(partition, kind.id_prefix + key, n),
                               *([chunk_id(partition, key, n)] if kind.id_prefix else []),
                               f"{kind.id_prefix}{key}_{n}", f"{key}_{n}", f"{key}#{n}",
                               *([f"{kind.pushed_prefix}{key}#{n}"] if kind.pushed_prefix else []),
                               *([key] if n == 0 else [])]))


def split_chunk_id(value: str, key: Optional[str] = None, partition: str = "") -> tuple[str, int]:
    """(item key, chunk number) of a stored id, in any of its forms:

    * chunk_id's;
    * `{key}_{n}`, the Lambdas' and the engine's routes';
    * `{key}#{n}`, the engine's re-embed's;
    * `{pushed_prefix}{key}#{n}`, the Mac's push's, which only `key` tells from a key that starts alike;
    * `{key}`, which is chunk 0.

    `key` is the row's own, which settles what the id alone cannot: a key may
    itself end in a separator and digits. The number is what follows the last
    separator, in every form. Without `key` it is read from the id."""
    match = None if value == key else _NUMBERED_ID.fullmatch(value)
    if match is None:
        return key or value, 0
    return key or match.group(1).removeprefix(_owner(partition)), int(match.group(2))


def collection_description(spec: ModelSpec) -> str:
    return json.dumps({"v": DESCRIPTION_VERSION, "model_type": spec.vendor, "model_name": spec.name, "dim": spec.dims,
                       "model_revision": spec.revision, "chunk_params": spec.chunk_params.as_dict()})


def parse_description(description: Optional[str]) -> Optional[dict]:
    if not description:
        return None
    try:
        meta = json.loads(description)
    except (ValueError, TypeError):
        return None
    return meta if isinstance(meta, dict) and "model_name" in meta else None


def schema_for(client, kind: ZillizKind, dims: int, description: str):
    """The schema and index of the collection the kind is written to, field
    for field what its Lambda processor creates."""
    from pymilvus import DataType

    kind = kind.among or kind
    schema = client.create_schema(auto_id=False, enable_dynamic_field=True, description=description)
    schema.add_field(field_name=ID_FIELD, datatype=DataType.VARCHAR, max_length=MAX_ID_BYTES, is_primary=True)
    schema.add_field(field_name=VECTOR_FIELD, datatype=DataType.FLOAT_VECTOR, dim=dims)
    schema.add_field(field_name=TEXT_FIELD, datatype=DataType.VARCHAR, max_length=MAX_TEXT_BYTES)
    schema.add_field(field_name=TITLE_FIELD, datatype=DataType.VARCHAR, max_length=MAX_TITLE_BYTES)
    if kind.parent_field:
        schema.add_field(field_name=kind.parent_field, datatype=DataType.VARCHAR, max_length=MAX_KEY_BYTES)
    schema.add_field(field_name=kind.key_field, datatype=DataType.VARCHAR, max_length=MAX_KEY_BYTES)
    if kind.versioned:
        schema.add_field(field_name=VERSION_FIELD, datatype=DataType.INT64)
    for name, size in kind.extra_fields.items():
        schema.add_field(field_name=name, datatype=DataType.VARCHAR, max_length=size)
    schema.add_field(field_name=CLIENT_FIELD, datatype=DataType.VARCHAR, max_length=MAX_CLIENT_BYTES)
    schema.add_field(field_name=CREATED_AT_FIELD, datatype=DataType.VARCHAR, max_length=MAX_CREATED_AT_BYTES)
    schema.add_field(field_name=CUSTOMER_ID_FIELD, datatype=DataType.VARCHAR, max_length=CUSTOMER_ID_MAX_LENGTH,
                     is_partition_key=True)
    index_params = client.prepare_index_params()
    index_params.add_index(field_name=VECTOR_FIELD, index_type=INDEX_TYPE, metric_type=METRIC)
    return schema, index_params


def _fit(value: Any, max_bytes: int) -> str:
    """The text cut to a VARCHAR field's size, which Milvus counts in bytes."""
    return str(value or "").encode("utf-8", errors="ignore")[:max_bytes].decode("utf-8", errors="ignore")


def _partition(partition: str) -> str:
    """A write under a cut id, or a read without one, would cross tenants."""
    if not isinstance(partition, str) or not partition.strip():
        raise ValueError("a partition is required")
    if len(partition.encode("utf-8")) > CUSTOMER_ID_MAX_LENGTH:
        raise ValueError(f"a partition is at most {CUSTOMER_ID_MAX_LENGTH} bytes")
    return partition


def _size(value: Any) -> int:
    """The characters a value takes in an `in [...]` list, separator included."""
    return len(literal(value)) + 2


def _groups(values: Sequence[Any], max_chars: int) -> Iterator[list[Any]]:
    """`values` cut so that each group's literals fit one `in [...]`."""
    group: list[Any] = []
    chars = 0
    for value in values:
        size = _size(value)
        if group and chars + size > max_chars:
            yield group
            group, chars = [], 0
        group.append(value)
        chars += size
    if group:
        yield group


def _once(hits: Sequence[VectorHit]) -> list[VectorHit]:
    """Best first, a chunk stored under two ids once."""
    nearest: dict[ChunkRef, VectorHit] = {}
    for hit in sorted(hits, key=nearness):
        nearest.setdefault(hit.ref, hit)
    return list(nearest.values())


def _deleted(result: Any) -> int:
    if isinstance(result, Mapping):
        return int(result.get("delete_count", 0) or 0)
    if isinstance(result, (list, tuple)):
        return len(result)
    return int(getattr(result, "delete_count", 0) or 0)


class _InTime:
    """A cluster's client whose requests take no longer than `seconds` allows."""

    def __init__(self, client: Any, seconds: Callable[[str], float]):
        self._client = client
        self._seconds = seconds

    def __getattr__(self, name: str) -> Any:
        if name in _LOCAL_CALLS:
            return getattr(self._client, name)

        def request(*args, **kwargs):
            with _within(self._seconds(name)) as left:
                # A client may connect only now.
                method = getattr(self._client, name)
                return method(*args, **kwargs, timeout=left())

        return request


@contextmanager
def _within(seconds: float) -> Iterator[Callable[[], float]]:
    """The time limit of one request, and what is left of it."""
    if seconds <= 0:
        raise TimeoutError("no time left for the vector store")
    end = time.monotonic() + seconds

    def left() -> float:
        return end - time.monotonic()

    with time_limit(left, instead=True):
        yield left


class ZillizVectors:
    """The VectorIndex port on each partition's own cluster.

    `client_for(partition)` returns that partition's Milvus client. `kinds`
    maps a library kind to its collections. `default_client` fills the row's
    `client` field when VectorRow.meta names none. `consistency_level` is
    passed on reads when set (the collection's own level otherwise). A filter
    longer than `max_filter_chars` is sent as several calls.

    A collection another writer is creating exists some seconds before it is
    loaded: an upsert or a delete that meets it then waits for it, up to
    `load_wait_seconds`. A search does not wait; it fails, and is answered by
    words.

    `timeout_seconds` (RagConfig.vector_timeout_seconds) is what one request
    may take, and what `client_for` may; making a collection has
    `load_wait_seconds` when that is more.

    `own_cluster`: whoever `client_for` answers for has the cluster alone.
    Without it `delete_outdated` leaves the rows whose ids do not name their
    customer: deleting one can take another customer's.

    `undescribed_model`: the model of the collections that carry its name and
    say of no model that they were made with it."""

    def __init__(self, client_for: Callable[[str], Any], kinds: Mapping[str, ZillizKind] = DEFAULT_KINDS, *,
                 default_client: str = "", consistency_level: Optional[str] = None,
                 search_params: Optional[Mapping[str, Any]] = None, insert_batch: int = DEFAULT_INSERT_BATCH,
                 max_filter_chars: int = DEFAULT_MAX_FILTER_CHARS, load_wait_seconds: float = DEFAULT_LOAD_WAIT_SECONDS,
                 timeout_seconds: float = RagConfig.vector_timeout_seconds, undescribed_model: Optional[str] = None,
                 own_cluster: bool = False):
        self._client_for = client_for
        self._kinds = dict(kinds)
        self._default_client = default_client
        self._read_options = {"consistency_level": consistency_level} if consistency_level else {}
        self._search_params = {**(search_params or {}), "metric_type": METRIC}
        self._insert_batch = max(1, int(insert_batch))
        self._max_filter_chars = max(1, int(max_filter_chars))
        self._load_wait_seconds = float(load_wait_seconds)
        self._timeout_seconds = float(timeout_seconds)
        self._undescribed_model = undescribed_model
        self._own_cluster = own_cluster
        if self._timeout_seconds <= 0:
            raise ValueError("a request needs some time")

    def _client(self, partition: str, *, writes: bool = False) -> _InTime:
        """The partition's client for one call of the port."""
        def seconds(name: str) -> float:
            most = self._timeout_seconds
            if name == "create_collection":
                most = max(most, self._load_wait_seconds)
            return seconds_for(most, past=most if writes else 0.0)

        with _within(seconds("connect")):
            return _InTime(self._client_for(partition), seconds)

    def _filters(self, partition: str, *conditions: tuple[str, Sequence[Any]], rows: Optional[str] = None) -> list[str]:
        """The partition's filters for `field in values` of every condition:
        one, or several when the values do not fit it. A row matches at most
        one. `rows` (_Place.rows) goes into each."""
        whose = [rows] if rows else []
        if not conditions:
            return [customer_filter(partition, rows)]
        wanted = {name: list(dict.fromkeys(values)) for name, values in conditions}
        sizes = {name: sum(map(_size, values)) for name, values in wanted.items()}
        room = self._max_filter_chars - len(customer_filter(
            partition, " and ".join([*whose, *(in_filter(name, ()) for name in wanted)])))
        # The shortest list first: what it leaves of its share goes to the longer ones, which then split less.
        shares = {}
        for left, name in zip(range(len(wanted), 0, -1), sorted(wanted, key=sizes.__getitem__)):
            shares[name] = min(sizes[name], room // left)
            room -= shares[name]
        parts = [[in_filter(name, group) for group in _groups(values, shares[name])] for name, values in wanted.items()]
        return [customer_filter(partition, " and ".join([*whose, *chosen])) for chosen in itertools.product(*parts)]

    def _delete(self, client, name: str, expression: str) -> int:
        """Deletes by a filter, once the collection is loaded."""
        deadline = time.monotonic() + seconds_for(self._load_wait_seconds, past=self._timeout_seconds)
        delay = 0.05
        while True:
            try:
                return _deleted(client.delete(collection_name=name, filter=expression))
            except Exception as e:
                if getattr(e, "code", None) != NOT_LOADED or time.monotonic() + delay > deadline:
                    raise
            time.sleep(delay)
            delay = min(2 * delay, 1.0)

    # --- rows ----------------------------------------------------------------
    def _kind(self, kind: str) -> ZillizKind:
        try:
            return self._kinds[kind]
        except KeyError:
            raise ValueError(f"{kind!r} has no Zilliz collection type") from None

    def record(self, partition: str, kind: str, row: VectorRow) -> dict:
        """The Milvus row of a chunk."""
        shape = self._kind(kind)
        if not row.key or len(row.key.encode("utf-8")) > MAX_KEY_BYTES:
            raise ValueError(f"an item key is 1 to {MAX_KEY_BYTES} bytes")
        meta = row.meta or {}
        record = {
            ID_FIELD: chunk_id(_partition(partition), shape.id_prefix + row.key, row.n),
            CUSTOMER_ID_FIELD: partition,
            VECTOR_FIELD: list(row.vector),
            TEXT_FIELD: _fit(row.text, MAX_TEXT_BYTES),
            TITLE_FIELD: _fit(meta.get("title"), MAX_TITLE_BYTES),
            shape.key_field: row.key,
            CLIENT_FIELD: _fit(meta.get("client") or self._default_client, MAX_CLIENT_BYTES),
            CREATED_AT_FIELD: _fit(row.created_at, MAX_CREATED_AT_BYTES),
        }
        if shape.parent_field:
            record[shape.parent_field] = _fit(row.parent, MAX_KEY_BYTES)
        if shape.scope_field and row.scope is not None:
            record[shape.scope_field] = str(row.scope)
        if shape.versioned:
            record[VERSION_FIELD] = int(row.version)
        for name, size in shape.extra_fields.items():
            record[name] = _fit(meta.get(name), size)
        if shape.among is not None:
            record.update(dict.fromkeys((shape.among.key_field, *shape.among.extra_fields), ""))
        if row.made_from:
            record[MADE_FROM_FIELD] = row.made_from
        return record

    def _output_fields(self, shape: ZillizKind) -> list[str]:
        fields = [shape.key_field, TITLE_FIELD, CLIENT_FIELD, CREATED_AT_FIELD, *shape.extra_fields]
        fields += [f for f in (shape.parent_field, shape.scope_field) if f]
        if shape.versioned:
            fields.append(VERSION_FIELD)
        return fields

    def _hit(self, partition: str, kind: str, shape: ZillizKind, hit) -> VectorHit:
        entity = hit.get("entity") or {}
        key, n = split_chunk_id(str(hit.get("id")), entity.get(shape.key_field) or None, partition)
        meta = {name: entity[name] for name in (TITLE_FIELD, CLIENT_FIELD, CREATED_AT_FIELD, VERSION_FIELD,
                                                *shape.extra_fields) if entity.get(name) not in (None, "")}
        scope = entity.get(shape.scope_field) if shape.scope_field else None
        parent = entity.get(shape.parent_field) if shape.parent_field else None
        return VectorHit(ChunkRef(partition, kind, key, n), float(hit.get("distance", 0.0)), scope or None,
                         parent or None, meta)

    # --- collections -----------------------------------------------------------
    def _recorded(self, client, name: str) -> tuple[Optional[int], dict]:
        """(dimensions, description metadata) of an existing collection."""
        described = client.describe_collection(name) or {}
        meta = parse_description(described.get("description")) or {}
        dims = None
        for schema_field in described.get("fields") or ():
            if schema_field.get("name") == VECTOR_FIELD:
                dims = (schema_field.get("params") or {}).get("dim")
        if dims is None:
            dims = meta.get("dim")
        return (int(dims) if dims is not None else None), meta

    def _has_fields(self, client, name: str, fields: Sequence[str]) -> bool:
        """Whether a collection has these fields of ours. On a customer's own
        cluster one that others made may have a name like ours."""
        from pymilvus import DataType

        types = {f.get("name"): f.get("type") for f in (client.describe_collection(name) or {}).get("fields") or ()}
        return all(types.get(f) == (DataType.INT64 if f == VERSION_FIELD else DataType.VARCHAR) for f in fields)

    def _mismatch(self, client, name: str, spec: ModelSpec) -> Optional[str]:
        dims, meta = self._recorded(client, name)
        if dims is not None and dims != spec.dims:
            raise ValueError(f"{spec.id} is indexed with {dims} dimensions, not {spec.dims}")
        if "model_revision" in meta and meta["model_revision"] != spec.revision:
            return MISMATCH_REVISION
        if "chunk_params" in meta and (meta["chunk_params"] or {}) != spec.chunk_params.as_dict():
            return MISMATCH_CHUNK_PARAMS
        return None

    def _ensure(self, client, kind: str, shape: ZillizKind, spec: ModelSpec) -> str:
        """The kind's collection for the model, created when missing."""
        name = collection_name(shape, spec.name)
        if not client.has_collection(name):
            schema, index_params = schema_for(client, shape, spec.dims, collection_description(spec))
            try:
                client.create_collection(collection_name=name, schema=schema, index_params=index_params)
                return name
            except Exception:
                # A concurrent writer created it between the two calls; anything else is a failure.
                if not client.has_collection(name):
                    raise
        mismatch = self._mismatch(client, name, spec)
        if mismatch is not None:
            metrics.count(metrics.COLLECTION_PARAM_MISMATCH, adapter=ADAPTER, kind=kind, model=spec.id, code=mismatch)
            logger.warning("collection_param_mismatch adapter=%s kind=%s code=%s", ADAPTER, kind, mismatch)
        return name

    def _collections(self, client, kinds: Mapping[str, ZillizKind], model: Optional[str], *,
                     retired: bool = False) -> list[tuple[str, Optional[str]]]:
        """The cluster's collections of `kinds`, one model's or every model's,
        each with the condition on the rows of these kinds there. `retired`:
        those of RETIRED_TOKENS too."""
        gone = [_Place(token, None) for token in RETIRED_TOKENS]
        places = [place for shape in kinds.values() for place in _places(shape)] + (gone if retired else [])
        if model is not None:
            model_name = split_model_id(model)[1]

            def of(name: str, token: str) -> bool:
                return name == _named(token, model_name)
        else:
            known = [place for shape in self._kinds.values() for place in _places(shape)] + gone
            tokens = sorted({place.token for place in known}, key=len, reverse=True)

            def of(name: str, token: str) -> bool:
                # The longest registered token that starts the name owns the collection.
                return next((t for t in tokens if name.startswith(t + "_")), None) == token
        found = []
        for name in client.list_collections():
            conditions = {place.rows for place in places if of(name, place.token)}
            if conditions:
                # Two kinds share a collection between them: both wanted is all of it.
                found.append((name, conditions.pop() if len(conditions) == 1 else None))
        return found

    def _existing(self, client, shape: ZillizKind, spec: ModelSpec) -> Iterator[tuple[str, Optional[str]]]:
        """The model's collections with rows of the kind, as _collections has them."""
        for place in _places(shape):
            name = _named(place.token, spec.name)
            if client.has_collection(name):
                yield name, place.rows

    # --- the port ------------------------------------------------------------
    def upsert(self, partition: str, kind: str, spec: ModelSpec, rows: Sequence[VectorRow]) -> int:
        with metrics.adapter_call(ADAPTER, "upsert"):
            shape = self._kind(kind)
            _partition(partition)
            records = []
            for row in rows:
                if len(row.vector) != spec.dims:
                    raise ValueError(f"{spec.id} vectors have {spec.dims} dimensions")
                records.append(self.record(partition, kind, row))
            if not records:
                return 0
            client = self._client(partition, writes=True)
            name = self._ensure(client, kind, shape, spec)
            written_to, *earlier = _places(shape)
            held = [(name, written_to.rows)]
            held += [(old, place.rows) for place in earlier if client.has_collection(old := _named(place.token, spec.name))]
            for collection, theirs in held:
                for expression in self._filters(partition, (shape.key_field, [row.key for row in rows]), rows=theirs):
                    self._delete(client, collection, expression)
            written = 0
            for start in range(0, len(records), self._insert_batch):
                batch = records[start:start + self._insert_batch]
                result = client.insert(collection_name=name, data=batch)
                written += int((result or {}).get("insert_count", len(batch)))
            return written

    def delete(self, partition: str, kind: Optional[str] = None, *, keys: Optional[Sequence[str]] = None,
               model: Optional[str] = None) -> int:
        with metrics.adapter_call(ADAPTER, "delete"):
            if keys is not None and kind is None:
                raise ValueError("deleting by keys needs the kind")
            _partition(partition)
            if kind is not None and kind not in self._kinds:
                return 0
            kinds = self._kinds if kind is None else {kind: self._kinds[kind]}
            if keys is not None and not keys:
                return 0
            client = self._client(partition, writes=True)
            removed = 0
            conditions = [] if keys is None else [(self._kinds[kind].key_field, keys)]
            for name, theirs in self._collections(client, kinds, model, retired=kind is None):
                for expression in self._filters(partition, *conditions, rows=theirs):
                    removed += self._delete(client, name, expression)
            return removed

    def delete_outdated(self, partition: str, kind: str, items: Mapping[str, CurrentText], *, besides: str,
                        sure: Callable[[], bool]) -> int:
        with metrics.adapter_call(ADAPTER, "delete_outdated"):
            _partition(partition)
            shape = self._kinds.get(kind)
            if shape is None or not items:
                return 0
            client = self._client(partition, writes=True)
            ours = {_named(place.token, split_model_id(besides)[1]) for place in _places(shape)}
            fields = [shape.key_field, TEXT_FIELD, *([VERSION_FIELD] if shape.versioned else [])]
            gone: list[tuple[str, str]] = []
            for name, theirs in self._collections(client, {kind: shape}, None):
                if name in ours:
                    continue
                try:
                    rows = [row for group in _groups(list(items), self._max_filter_chars // 2)
                            for row in self._every_row(client, name, partition, " and ".join(
                                [*([theirs] if theirs else []), in_filter(shape.key_field, group)]), fields)]
                except Exception as e:
                    # What says nothing about the others keeps none of them from being cleaned.
                    if not self._has_fields(client, name, [ID_FIELD, CUSTOMER_ID_FIELD, *fields]):
                        continue
                    if getattr(e, "code", None) != NOT_LOADED:
                        raise
                    metrics.count(metrics.ADAPTER_ERRORS, adapter=ADAPTER, operation="delete_outdated", code="not_loaded")
                    continue
                old = {row[shape.key_field] for row in rows
                       if not items[row[shape.key_field]].has(row.get(VERSION_FIELD), row.get(TEXT_FIELD))}
                ids = [str(row[ID_FIELD]) for row in rows if row[shape.key_field] in old
                       and (self._own_cluster or str(row[ID_FIELD]).startswith(_owner(partition)))]
                if ids:
                    gone += [(name, expression) for expression in self._filters(partition, (ID_FIELD, ids), rows=theirs)]
            if not gone or not sure():
                return 0
            return sum(self._delete(client, name, expression) for name, expression in gone)

    def search(self, partition: str, spec: ModelSpec, vector: Sequence[float], *,
               kinds: Optional[Sequence[str]] = None, scopes: Optional[Sequence[str]] = None,
               parents: Optional[Sequence[str]] = None, top_k: int = 50,
               keys: Optional[Sequence[str]] = None) -> list[VectorHit]:
        with metrics.adapter_call(ADAPTER, "search"):
            query = [float(x) for x in vector]
            if len(query) != spec.dims:
                raise ValueError(f"{spec.id} vectors have {spec.dims} dimensions")
            _partition(partition)
            if not any(query) or top_k <= 0 or any(f is not None and not f for f in (kinds, scopes, parents, keys)):
                return []
            wanted = self._kinds if kinds is None else {k: self._kinds[k] for k in dict.fromkeys(kinds) if k in self._kinds}
            hits: list[VectorHit] = []
            unchecked: list[VectorHit] = []
            client = self._client(partition)
            existing = set(client.list_collections())
            for kind, shape, place in [(k, s, p) for k, s in wanted.items() for p in _places(s)]:
                name = _named(place.token, spec.name)
                if name not in existing:
                    continue
                asked = [(shape.key_field, keys), (shape.scope_field, scopes), (shape.parent_field, parents)]
                conditions = [(field_name, values) for field_name, values in asked if field_name and values is not None]
                recorded = all(field_name for field_name, values in asked if values is not None)
                limit = min(top_k if recorded else top_k * UNRECORDED_OVERFETCH, MAX_TOP_K)
                for expression in self._filters(partition, *conditions, rows=place.rows):
                    found = client.search(collection_name=name, data=[query], filter=expression, limit=limit,
                                          output_fields=self._output_fields(shape),
                                          search_params=dict(self._search_params), **self._read_options)
                    (hits if recorded else unchecked).extend(
                        self._hit(partition, kind, shape, hit) for hit in (found[0] if found else ()))
            return _once(_once(hits)[:top_k] + _once(unchecked))

    def texts(self, partition: str, refs: Sequence[ChunkRef], spec: ModelSpec) -> dict[ChunkRef, str]:
        with metrics.adapter_call(ADAPTER, "texts"):
            _partition(partition)
            wanted: dict[str, set[ChunkRef]] = {}
            for ref in refs:
                if ref.partition == partition and ref.kind in self._kinds:
                    wanted.setdefault(ref.kind, set()).add(ref)
            if not wanted:
                return {}
            client = self._client(partition)
            found: dict[ChunkRef, str] = {}
            for kind, chunks in wanted.items():
                shape = self._kinds[kind]
                ids = [stored for ref in chunks for stored in stored_ids(partition, shape, ref.key, ref.n)]
                for name, theirs in self._existing(client, shape, spec):
                    for expression in self._filters(partition, (ID_FIELD, ids), rows=theirs):
                        for row in client.query(collection_name=name, filter=expression,
                                                output_fields=[ID_FIELD, shape.key_field, TEXT_FIELD], **self._read_options):
                            stored = str(row.get(ID_FIELD))
                            key = row.get(shape.key_field) or None
                            ref = ChunkRef(partition, kind, *split_chunk_id(stored, key, partition))
                            ours = stored == chunk_id(partition, shape.id_prefix + ref.key, ref.n)
                            if ref in chunks and row.get(TEXT_FIELD) and (ours or ref not in found):
                                found[ref] = row[TEXT_FIELD]
            return found

    def count(self, partition: str, spec: ModelSpec, kind: Optional[str] = None) -> int:
        with metrics.adapter_call(ADAPTER, "count"):
            _partition(partition)
            if kind is not None and kind not in self._kinds:
                return 0
            kinds = self._kinds if kind is None else {kind: self._kinds[kind]}
            client = self._client(partition)
            total = 0
            for name, theirs in self._collections(client, kinds, spec.id):
                rows = client.query(collection_name=name, filter=customer_filter(partition, theirs),
                                    output_fields=["count(*)"], **self._read_options)
                total += int(rows[0]["count(*)"]) if rows else 0
            return total

    def versions(self, partition: str, spec: ModelSpec, kind: str, keys: Sequence[str]) -> dict[str, Optional[int]]:
        with metrics.adapter_call(ADAPTER, "versions"):
            _partition(partition)
            shape = self._kinds.get(kind)
            wanted = list(dict.fromkeys(keys))
            if shape is None or not wanted:
                return {}
            client = self._client(partition)
            fields = [shape.key_field, VERSION_FIELD] if shape.versioned else [shape.key_field]
            found: dict[str, Optional[int]] = {}
            for name, theirs in self._existing(client, shape, spec):
                left = [key for key in wanted if key not in found]
                while left:
                    full = False
                    for expression in self._filters(partition, (shape.key_field, left), rows=theirs):
                        rows = client.query(collection_name=name, filter=expression, output_fields=fields, limit=MAX_TOP_K,
                                            **self._read_options)
                        full = full or len(rows) >= MAX_TOP_K
                        for row in rows:
                            version = row.get(VERSION_FIELD) if shape.versioned else None
                            found.setdefault(row[shape.key_field], None if version is None else int(version))
                    # A full answer may have left items out: those not seen yet are asked for again.
                    left = [key for key in left if key not in found] if full else []
            return found

    def holds(self, partition: str, spec: ModelSpec, kind: str, key: str, made_from: str, chunks: int) -> bool:
        with metrics.adapter_call(ADAPTER, "holds"):
            _partition(partition)
            shape = self._kinds.get(kind)
            if shape is None or not made_from or not 0 < chunks < MAX_TOP_K:
                return False
            client = self._client(partition)
            name = collection_name(shape, spec.name)
            if not client.has_collection(name):
                return False
            # What another process deleted a moment ago is not there any more.
            (expression,) = self._filters(partition, (shape.key_field, [key]), rows=_places(shape)[0].rows)
            rows = client.query(collection_name=name, filter=expression,
                                output_fields=[ID_FIELD, MADE_FROM_FIELD], limit=MAX_TOP_K,
                                **{**self._read_options, "consistency_level": "Strong"})
            numbers = {split_chunk_id(str(row[ID_FIELD]), key, partition)[1] for row in rows
                       if row.get(MADE_FROM_FIELD) == made_from}
            return len(rows) == len(numbers) == chunks

    def _every_row(self, client, name: str, partition: str, extra: Optional[str], fields: Sequence[str]) -> Iterator[dict]:
        """Every row of the partition that `extra` lets through, read by ranges
        of the id. A full answer may have left rows out, whichever they are:
        its range is asked for again in two halves."""
        ranges: list[tuple[Optional[str], Optional[str]]] = [(None, None)]
        while ranges:
            low, high = ranges.pop()
            conditions = [condition for condition in (
                extra, None if low is None else f"{ID_FIELD} > {literal(low)}",
                None if high is None else f"{ID_FIELD} <= {literal(high)}") if condition]
            rows = client.query(collection_name=name, filter=customer_filter(partition, " and ".join(conditions) or None),
                                output_fields=[ID_FIELD, *fields], limit=MAX_TOP_K, **self._read_options)
            ids = sorted({str(row[ID_FIELD]) for row in rows}) if len(rows) >= MAX_TOP_K else []
            if len(ids) < 2:
                yield from rows
                continue
            middle = ids[(len(ids) - 1) // 2]
            ranges += [(middle, high), (low, middle)]

    def keys(self, partition: str, kind: str, *, parent: Optional[str] = None) -> dict[str, Optional[str]]:
        with metrics.adapter_call(ADAPTER, "keys"):
            _partition(partition)
            shape = self._kinds.get(kind)
            # A row without a parent holds "" there.
            if shape is None or parent is not None and not (parent and shape.parent_field):
                return {}
            of_parent = [] if parent is None else [in_filter(shape.parent_field, [parent])]
            fields = [f for f in (shape.key_field, shape.parent_field) if f]
            client = self._client(partition)
            found: dict[str, Optional[str]] = {}
            for name, theirs in self._collections(client, {kind: shape}, None):
                extra = " and ".join([*([theirs] if theirs else []), *of_parent]) or None
                for row in self._every_row(client, name, partition, extra, fields):
                    if row.get(shape.key_field):
                        found[row[shape.key_field]] = (row.get(shape.parent_field) or None) if shape.parent_field else None
            return found

    def _model_of(self, client, name: str, token: str) -> Optional[str]:
        """The id of the model a collection was made with, None when it cannot be told or is not the one it is named by."""
        meta = parse_description((client.describe_collection(name) or {}).get("description")) or {}
        vendor, model_name = meta.get("model_type"), meta.get("model_name")
        if not vendor or not model_name:
            if self._undescribed_model is None:
                return None
            vendor, model_name = split_model_id(self._undescribed_model)
        return f"{vendor}/{model_name}" if name == _named(token, model_name) else None

    def models(self, partition: str, *, kinds: Optional[Sequence[str]] = None, besides: Sequence[str] = ()) -> list[str]:
        with metrics.adapter_call(ADAPTER, "models"):
            _partition(partition)
            wanted = self._kinds if kinds is None else {k: self._kinds[k] for k in dict.fromkeys(kinds) if k in self._kinds}
            left_out = {split_model_id(model)[1] for model in besides}
            tokens = sorted({place.token for shape in wanted.values() for place in _places(shape)}, key=len, reverse=True)
            client = self._client(partition)
            found: dict[str, str] = {}
            # A platform cluster has every customer's collections: what says that these rows are there is a row.
            for name, theirs in self._collections(client, wanted, None):
                token = next(t for t in tokens if name.startswith(t + "_"))
                named = name[len(token) + 1:]
                if named in found or any(name == _named(token, model) for model in left_out):
                    continue
                if client.query(collection_name=name, filter=customer_filter(partition, theirs), output_fields=[ID_FIELD],
                                limit=1, **self._read_options):
                    model = self._model_of(client, name, token)
                    if model is not None:
                        found[named] = model
            return sorted(found.values())

    def describe(self, kind: str, spec: ModelSpec, *, partition: Optional[str] = None) -> Optional[CollectionInfo]:
        """`partition` is required: a collection lives on its customer's cluster."""
        with metrics.adapter_call(ADAPTER, "describe"):
            if partition is None:
                raise ValueError("describe needs the partition whose cluster holds the collection")
            shape = self._kinds.get(kind)
            if shape is None:
                return None
            client = self._client(_partition(partition))
            name = collection_name(shape, spec.name)
            if not client.has_collection(name):
                return None
            dims, meta = self._recorded(client, name)
            return CollectionInfo(kind, spec.id, dims if dims is not None else spec.dims, meta.get("model_revision"),
                                  dict(meta.get("chunk_params") or {}))
