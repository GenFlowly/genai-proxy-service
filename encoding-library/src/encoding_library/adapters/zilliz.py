"""Vectors in a customer's Zilliz/Milvus cluster: one collection for each
vector size, `rag_vectors_{dimensions}`, for every customer, kind and model. A
free cluster takes five collections, and the hosted models need three sizes.

The host resolves a partition's cluster (`client_for`); nothing here reads an
endpoint, a token or a table.

An entry is labelled with its customer (the partition key), its kind and its
model's family: a model without one is its own (ModelSpec.space). Vectors of
two families of one size say nothing about each other, so every read asks for
one family, and the condition is made here from the ModelSpec of the call
(`labelled`): no caller passes it, and none can leave it out. A family's
models share its vectors: what is asked for one of them is answered for all.
The exact model is in the entry too, for information, and for a deletion of
one model.

An entry's id names all three and the item:
`<hash of the partition>:{kind}:{family}:{key}_{n}`. Milvus deletes by id
within a physical partition (of 16), which customers share, whatever else a
filter asks: two entries that differ in any label never share an id. Milvus's
own upsert removes an id in every physical partition: it is not used here,
nor may it be on these collections.

An upsert deletes the items' earlier entries and then inserts. Milvus has no
transaction across the two: a failure between them leaves those items without
vectors until the write is repeated, and an insert does not replace an entry
with the same id, so the delete always comes first.

A cluster is its customer's own, and what is in it may be too. A collection of
our name that is not ours, by its description, its fields and its size, is
never written to, read or deleted from: a write to it raises NameTaken, a read
finds nothing. When the cluster has no room for the collection a write raises
VectorStoreFull. Both are a store's failure to the pipeline: the partition is
on hold by that name, its items wait, and `ready` tells before anything is
bought.

An entry says with which revision of its model and which chunk parameters it
was made. A write with others than the customer's entries of the model have is
counted (COLLECTION_PARAM_MISMATCH) and stored.

The collections of before, one for each type and model (zilliz_by_type), are
never searched. delete() clears them first and then these, and keys() names
the items of both, so what is deleted does not come back by the copy
(zilliz_copy). An entry the copy made has COPIED at the end of its id: a save
replaces it as any other, and the copy can take its own back without the ones
of a save beside it. Until one of them has, a chunk may be there twice; it is
answered once. count() counts entries.
"""
import hashlib
import json
import logging
import re
from typing import Any, Callable, Iterator, Mapping, Optional, Sequence
from urllib.parse import quote

from encoding_library.adapters import zilliz_by_type
from encoding_library.adapters.zilliz_requests import (
    CUSTOMER_ID_FIELD, CUSTOMER_ID_MAX_LENGTH, ID_FIELD, MAX_ROWS, Requests, Tenant, checked_partition, fit, in_filter,
    literal, together,
)
from encoding_library.core import metrics
from encoding_library.core.config import RagConfig
from encoding_library.core.index.vectors import CurrentText, nearness
from encoding_library.core.registry import ModelSpec
from encoding_library.core.types import ChunkRef, CollectionInfo, VectorHit, VectorRow

logger = logging.getLogger(__name__)

ADAPTER = "zilliz"
MISMATCH_REVISION = "revision"
MISMATCH_CHUNK_PARAMS = "chunk_params"

COLLECTION_PREFIX = "rag_vectors_"
_NAME = re.compile(COLLECTION_PREFIX + r"([1-9][0-9]*)")
LAYOUT_VERSION = 1

VECTOR_FIELD = "vector"
TEXT_FIELD = "text"
KIND_FIELD = "kind"
FAMILY_FIELD = "family"
KEY_FIELD = "item_key"
NUMBER_FIELD = "n"
PARENT_FIELD = "parent"
SCOPE_FIELD = "scope"
VERSION_FIELD = "version"
CREATED_AT_FIELD = "created_at"
MODEL_FIELD = "model"
# The model's revision and the chunk parameters, as _made_with writes them; "" where nobody knows.
MADE_WITH_FIELD = "made_with"
MADE_FROM_FIELD = "made_from"
# What of VectorRow.meta an entry keeps.
META_FIELDS = ("title", "client", "category")

MAX_ID_BYTES = 256
MAX_KEY_BYTES = 256
MAX_TEXT_BYTES = 65535
MAX_LABEL_BYTES = {KIND_FIELD: 64, FAMILY_FIELD: 256, MODEL_FIELD: 256}
_VARCHARS = {
    TEXT_FIELD: MAX_TEXT_BYTES, **MAX_LABEL_BYTES, KEY_FIELD: MAX_KEY_BYTES, PARENT_FIELD: 256, SCOPE_FIELD: 256,
    CREATED_AT_FIELD: 64, MADE_WITH_FIELD: 1024, MADE_FROM_FIELD: 64, "title": 512, "client": 100, "category": 256,
}
_INTEGERS = (NUMBER_FIELD, VERSION_FIELD)
_HIT_FIELDS = (KIND_FIELD, KEY_FIELD, NUMBER_FIELD, PARENT_FIELD, SCOPE_FIELD, VERSION_FIELD, CREATED_AT_FIELD, *META_FIELDS)

METRIC = "COSINE"
INDEX_TYPE = "AUTOINDEX"
COPIED = "+"
_LONG_NAME_DIGITS = 32

DEFAULT_INSERT_BATCH = 200
# What a search asks for past top_k: the hits within `nearness` of the last one, and the second entries of a chunk being copied.
TIE_ROOM = 16
DEFAULT_LOAD_WAIT_SECONDS = 30.0
# The platform cluster's tenant guard refuses a longer filter: about 1,600 keys that are UUIDs. Milvus itself takes far
# more (2.6 answered a filter of 100,000 keys, 3.9M characters; one several times that ran the server out of memory).
DEFAULT_MAX_FILTER_CHARS = 65_536

# How Milvus and Zilliz refuse one collection more than the cluster, its database or its plan takes: a code of
# Milvus's own, or a message that says so.
_FULL_CODE = 102
_FULL_TEXT = re.compile(r"\b(limit|maximum|exceed\w*)\b.{0,60}\bcollections?\b|\bcollections?\b.{0,60}\b(limit|maximum|exceed\w*)\b",
                        re.IGNORECASE | re.DOTALL)


class VectorStoreFull(RuntimeError):
    """The cluster has no room for the collection of this vector size. The message is the class's name."""

    def __init__(self):
        super().__init__(type(self).__name__)


class NameTaken(RuntimeError):
    """A collection that is not ours has the name of one of ours. The message is the class's name."""

    def __init__(self):
        super().__init__(type(self).__name__)


def collection_name(dims: int) -> str:
    return f"{COLLECTION_PREFIX}{int(dims)}"


def dims_of(name: str) -> Optional[int]:
    """The vector size a collection of ours has by its name, None for any other name."""
    match = _NAME.fullmatch(name)
    return int(match.group(1)) if match else None


def family_of(spec: ModelSpec) -> str:
    return spec.space[0]


def chunk_id(partition: str, kind: str, family: str, key: str, n: int, *, copied: bool = False) -> str:
    """A name that would be longer than an id may be stands in it as its hash;
    the entry's fields have it whole."""
    # Quoted, so that no kind or family ends where another one would.
    name = f"{quote(kind, safe='')}:{quote(family, safe='/')}:{key}"
    end = f"_{int(n)}{COPIED if copied else ''}"
    whole = zilliz_by_type.owner(partition) + name + end
    if len(whole.encode("utf-8")) <= MAX_ID_BYTES:
        return whole
    return zilliz_by_type.owner(partition) + hashlib.sha256(name.encode("utf-8")).hexdigest()[:_LONG_NAME_DIGITS] + end


def is_copied(stored_id: str) -> bool:
    return stored_id.endswith(COPIED)


def _made_with(revision: Optional[str], chunk_params: Mapping[str, Any]) -> str:
    return json.dumps({"revision": revision, "chunk_params": dict(chunk_params)}, sort_keys=True)


def made_with(spec: ModelSpec) -> str:
    return _made_with(spec.revision, spec.chunk_params.as_dict())


def made_as_described(description: Mapping[str, Any]) -> str:
    """The same for the entries of an older collection, "" when its description says neither."""
    if "model_revision" not in description or "chunk_params" not in description:
        return ""
    return _made_with(description["model_revision"], description["chunk_params"] or {})


def collection_description(dims: int) -> str:
    return json.dumps({"layout": COLLECTION_PREFIX, "v": LAYOUT_VERSION, "dim": int(dims)}, sort_keys=True)


def schema_for(client, dims: int):
    from pymilvus import DataType

    schema = client.create_schema(auto_id=False, enable_dynamic_field=True, description=collection_description(dims))
    schema.add_field(field_name=ID_FIELD, datatype=DataType.VARCHAR, max_length=MAX_ID_BYTES, is_primary=True)
    schema.add_field(field_name=VECTOR_FIELD, datatype=DataType.FLOAT_VECTOR, dim=dims)
    schema.add_field(field_name=CUSTOMER_ID_FIELD, datatype=DataType.VARCHAR, max_length=CUSTOMER_ID_MAX_LENGTH,
                     is_partition_key=True)
    for name, size in _VARCHARS.items():
        schema.add_field(field_name=name, datatype=DataType.VARCHAR, max_length=size)
    for name in _INTEGERS:
        schema.add_field(field_name=name, datatype=DataType.INT64)
    index_params = client.prepare_index_params()
    index_params.add_index(field_name=VECTOR_FIELD, index_type=INDEX_TYPE, metric_type=METRIC)
    return schema, index_params


def is_ours(described: Mapping[str, Any], dims: int) -> bool:
    """Whether describe_collection() tells of a collection this adapter made for vectors of this size."""
    from pymilvus import DataType

    try:
        meta = json.loads(described.get("description") or "")
    except (ValueError, TypeError):
        return False
    if not isinstance(meta, dict) or (meta.get("layout"), meta.get("dim")) != (COLLECTION_PREFIX, dims):
        return False
    fields = {one.get("name"): one for one in described.get("fields") or ()}

    def has(name: str, datatype, **params) -> bool:
        one = fields.get(name) or {}
        return one.get("type") == datatype and all(
            int((one.get("params") or {}).get(param) or 0) == value for param, value in params.items())

    return (has(ID_FIELD, DataType.VARCHAR, max_length=MAX_ID_BYTES) and bool(fields[ID_FIELD].get("is_primary"))
            and has(VECTOR_FIELD, DataType.FLOAT_VECTOR, dim=dims)
            and has(CUSTOMER_ID_FIELD, DataType.VARCHAR) and bool(fields[CUSTOMER_ID_FIELD].get("is_partition_key"))
            and all(has(name, DataType.VARCHAR, max_length=size) for name, size in _VARCHARS.items())
            and all(has(name, DataType.INT64) for name in _INTEGERS))


def our_collections(client, names: Sequence[str]) -> Iterator[str]:
    """Those of a cluster's collections that this adapter made. One that only
    has the name is counted and left alone."""
    for name in names:
        dims = dims_of(name)
        if dims is None:
            continue
        if is_ours(client.describe_collection(name) or {}, dims):
            yield name
        else:
            _count_taken()


def _count_taken() -> None:
    metrics.count(metrics.ADAPTER_ERRORS, adapter=ADAPTER, operation="describe_collection", code=NameTaken.__name__)
    logger.warning("A collection of another shape has the name of one of ours: code=%s", NameTaken.__name__)


def _is_full(error: Exception) -> bool:
    return getattr(error, "code", None) == _FULL_CODE or _FULL_TEXT.search(str(error)) is not None


def _once(hits: Sequence[VectorHit]) -> list[VectorHit]:
    """Best first, a chunk stored under two ids once."""
    nearest: dict[ChunkRef, VectorHit] = {}
    for hit in sorted(hits, key=nearness):
        nearest.setdefault(hit.ref, hit)
    return list(nearest.values())


class ZillizVectors:
    """The VectorIndex port on each partition's own cluster.

    `client_for(partition)` returns that partition's Milvus client.
    `default_client` fills the entry's `client` field when VectorRow.meta names
    none. `consistency_level` is passed on reads when set (the collection's own
    level otherwise). A filter longer than `max_filter_chars` is sent as
    several calls.

    A collection another writer is creating exists some seconds before it is
    loaded: an upsert or a delete that meets it then waits for it, up to
    `load_wait_seconds`. A search does not wait; it fails, and is answered by
    words. `timeout_seconds` (RagConfig.vector_timeout_seconds): see
    zilliz_requests."""

    def __init__(self, client_for: Callable[[str], Any], *, default_client: str = "",
                 consistency_level: Optional[str] = None, search_params: Optional[Mapping[str, Any]] = None,
                 insert_batch: int = DEFAULT_INSERT_BATCH, max_filter_chars: int = DEFAULT_MAX_FILTER_CHARS,
                 load_wait_seconds: float = DEFAULT_LOAD_WAIT_SECONDS,
                 timeout_seconds: float = RagConfig.vector_timeout_seconds):
        self._requests = Requests(client_for, float(timeout_seconds), float(load_wait_seconds), max(1, int(max_filter_chars)),
                                  {"consistency_level": consistency_level} if consistency_level else {})
        self._default_client = default_client
        self._search_params = {**(search_params or {}), "metric_type": METRIC}
        self._insert_batch = max(1, int(insert_batch))

    def open(self, partition: str, *, writes: bool = False) -> Tenant:
        return self._requests.open(partition, writes=writes)

    # --- entries ---------------------------------------------------------------
    @staticmethod
    def labelled(spec: ModelSpec, kinds: Optional[Sequence[str]] = None) -> str:
        """The condition on an entry's labels, beside the customer's, which every filter of a Tenant has."""
        return together(in_filter(KIND_FIELD, list(dict.fromkeys(kinds))) if kinds is not None else None,
                        f"{FAMILY_FIELD} == {literal(family_of(spec))}")

    def record(self, partition: str, kind: str, spec: ModelSpec, row: VectorRow, *, copied_with: Optional[str] = None) -> dict:
        """The entry of a chunk. `copied_with` is the MADE_WITH_FIELD of one the copy makes."""
        if len(row.vector) != spec.dims:
            raise ValueError(f"{spec.id} vectors have {spec.dims} dimensions")
        if not row.key or len(row.key.encode("utf-8")) > MAX_KEY_BYTES:
            raise ValueError(f"an item key is 1 to {MAX_KEY_BYTES} bytes")
        labels = {KIND_FIELD: kind, FAMILY_FIELD: family_of(spec), MODEL_FIELD: spec.id}
        for name, value in labels.items():
            if not isinstance(value, str) or not value or len(value.encode("utf-8")) > MAX_LABEL_BYTES[name]:
                raise ValueError(f"a {name} is 1 to {MAX_LABEL_BYTES[name]} bytes")
        meta = {**{name: None for name in META_FIELDS}, **(row.meta or {})}
        texts = {TEXT_FIELD: row.text, PARENT_FIELD: row.parent, SCOPE_FIELD: row.scope, CREATED_AT_FIELD: row.created_at,
                 MADE_FROM_FIELD: row.made_from, "title": meta["title"], "client": meta["client"] or self._default_client,
                 "category": meta["category"]}
        return {
            ID_FIELD: chunk_id(checked_partition(partition), kind, labels[FAMILY_FIELD], row.key, row.n,
                               copied=copied_with is not None),
            CUSTOMER_ID_FIELD: partition, VECTOR_FIELD: list(row.vector), **labels, KEY_FIELD: row.key,
            NUMBER_FIELD: int(row.n), VERSION_FIELD: int(row.version),
            MADE_WITH_FIELD: made_with(spec) if copied_with is None else copied_with,
            **{name: fit(value, _VARCHARS[name]) for name, value in texts.items()}}

    @staticmethod
    def _hit(partition: str, hit: Mapping) -> VectorHit:
        entity = hit.get("entity") or {}
        meta = {name: entity[name] for name in (*META_FIELDS, CREATED_AT_FIELD, VERSION_FIELD) if entity.get(name)}
        return VectorHit(ChunkRef(partition, entity[KIND_FIELD], entity[KEY_FIELD], int(entity[NUMBER_FIELD])),
                         float(hit.get("distance", 0.0)), entity.get(SCOPE_FIELD) or None, entity.get(PARENT_FIELD) or None, meta)

    # --- collections -------------------------------------------------------------
    @staticmethod
    def _described(tenant: Tenant, name: str) -> Optional[Mapping[str, Any]]:
        return (tenant.client.describe_collection(name) or {}) if tenant.client.has_collection(name) else None

    def held_in(self, tenant: Tenant, spec: ModelSpec) -> Optional[str]:
        """The collection to read the model's vectors from, None while there is none of ours."""
        name = collection_name(spec.dims)
        described = self._described(tenant, name)
        if described is None:
            return None
        if is_ours(described, spec.dims):
            return name
        _count_taken()
        return None

    def ensure(self, tenant: Tenant, spec: ModelSpec) -> str:
        """The collection to write the model's vectors to, made when missing."""
        name = collection_name(spec.dims)
        described = self._described(tenant, name)
        if described is None:
            schema, index_params = schema_for(tenant.client, spec.dims)
            try:
                tenant.client.create_collection(collection_name=name, schema=schema, index_params=index_params)
                return name
            except Exception as e:
                # Another writer may have made it between the two calls.
                described = self._described(tenant, name)
                if described is None:
                    if _is_full(e):
                        raise VectorStoreFull() from None
                    raise
        if not is_ours(described, spec.dims):
            _count_taken()
            raise NameTaken()
        return name

    @staticmethod
    def _our_collections(tenant: Tenant, names: Optional[Sequence[str]] = None) -> list[str]:
        return list(our_collections(tenant.client, tenant.client.list_collections() if names is None else names))

    def _count_mismatch(self, tenant: Tenant, name: str, kind: str, spec: ModelSpec) -> None:
        mine = made_with(spec)
        (expression,) = tenant.filters(rows=together(
            self.labelled(spec, [kind]), f"{MODEL_FIELD} == {literal(spec.id)}", f'{MADE_WITH_FIELD} != ""',
            f"{MADE_WITH_FIELD} != {literal(mine)}"))
        for row in tenant.when_loaded(lambda: tenant.query(name, expression, [MADE_WITH_FIELD], limit=1)):
            theirs, ours = json.loads(row[MADE_WITH_FIELD]), json.loads(mine)
            for code in (MISMATCH_REVISION, MISMATCH_CHUNK_PARAMS):
                if theirs[code] != ours[code]:
                    metrics.count(metrics.COLLECTION_PARAM_MISMATCH, adapter=ADAPTER, kind=kind, model=spec.id, code=code)
                    logger.warning("collection_param_mismatch adapter=%s kind=%s code=%s", ADAPTER, kind, code)

    def insert(self, tenant: Tenant, name: str, records: Sequence[Mapping]) -> int:
        written = 0
        for start in range(0, len(records), self._insert_batch):
            batch = list(records[start:start + self._insert_batch])
            result = tenant.client.insert(collection_name=name, data=batch)
            written += int((result or {}).get("insert_count", len(batch)))
        return written

    # --- the port ------------------------------------------------------------
    def ready(self, partition: str, spec: ModelSpec) -> None:
        with metrics.adapter_call(ADAPTER, "ready"):
            self.ensure(self.open(partition, writes=True), spec)

    def upsert(self, partition: str, kind: str, spec: ModelSpec, rows: Sequence[VectorRow]) -> int:
        with metrics.adapter_call(ADAPTER, "upsert"):
            checked_partition(partition)
            records = [self.record(partition, kind, spec, row) for row in rows]
            if not records:
                return 0
            tenant = self.open(partition, writes=True)
            name = self.ensure(tenant, spec)
            self._count_mismatch(tenant, name, kind, spec)
            for expression in tenant.filters((KEY_FIELD, [row.key for row in rows]), rows=self.labelled(spec, [kind])):
                tenant.delete(name, expression)
            return self.insert(tenant, name, records)

    def delete(self, partition: str, kind: Optional[str] = None, *, keys: Optional[Sequence[str]] = None,
               model: Optional[str] = None) -> int:
        with metrics.adapter_call(ADAPTER, "delete"):
            if keys is not None and kind is None:
                raise ValueError("deleting by keys needs the kind")
            checked_partition(partition)
            if keys is not None and not keys:
                return 0
            tenant = self.open(partition, writes=True)
            by_type = zilliz_by_type.ByType(tenant)
            removed, failure = 0, None
            # The older ones first: a copy that runs beside this looks for them again after it has written.
            try:
                removed += by_type.delete(kind, keys=keys, model=model)
            except Exception as e:
                failure = e
            labels = together(in_filter(KIND_FIELD, [kind]) if kind is not None else None,
                              f"{MODEL_FIELD} == {literal(model)}" if model is not None else None)
            for name in self._our_collections(tenant, by_type.names):
                for expression in tenant.filters(*([] if keys is None else [(KEY_FIELD, keys)]), rows=labels):
                    removed += tenant.delete(name, expression)
            if failure is not None:
                raise failure
            return removed

    def delete_outdated(self, partition: str, kind: str, items: Mapping[str, CurrentText], *, besides: ModelSpec,
                        sure: Callable[[], bool]) -> int:
        with metrics.adapter_call(ADAPTER, "delete_outdated"):
            checked_partition(partition)
            if not items:
                return 0
            tenant = self.open(partition, writes=True)
            others = together(in_filter(KIND_FIELD, [kind]), f"{FAMILY_FIELD} != {literal(family_of(besides))}")
            gone: list[tuple[str, str]] = []
            for name in self._our_collections(tenant):
                rows = [row for extra in tenant.extras((KEY_FIELD, list(items)), rows=others)
                        for row in tenant.every_row(name, extra, [KEY_FIELD, FAMILY_FIELD, VERSION_FIELD, TEXT_FIELD])]
                old = {(row[KEY_FIELD], row[FAMILY_FIELD]) for row in rows
                       if not items[row[KEY_FIELD]].has(row[VERSION_FIELD], row.get(TEXT_FIELD))}
                ids = [str(row[ID_FIELD]) for row in rows if (row[KEY_FIELD], row[FAMILY_FIELD]) in old]
                if ids:
                    gone += [(name, expression) for expression in tenant.filters((ID_FIELD, ids), rows=others)]
            if not gone or not sure():
                return 0
            return sum(tenant.delete(name, expression) for name, expression in gone)

    def search(self, partition: str, spec: ModelSpec, vector: Sequence[float], *,
               kinds: Optional[Sequence[str]] = None, scopes: Optional[Sequence[str]] = None,
               parents: Optional[Sequence[str]] = None, top_k: int = 50,
               keys: Optional[Sequence[str]] = None) -> list[VectorHit]:
        with metrics.adapter_call(ADAPTER, "search"):
            query = [float(x) for x in vector]
            if len(query) != spec.dims:
                raise ValueError(f"{spec.id} vectors have {spec.dims} dimensions")
            checked_partition(partition)
            if not any(query) or top_k <= 0 or any(f is not None and not f for f in (kinds, scopes, parents, keys)):
                return []
            tenant = self.open(partition)
            name = self.held_in(tenant, spec)
            if name is None:
                return []
            conditions = [(field, values) for field, values in ((KEY_FIELD, keys), (SCOPE_FIELD, scopes), (PARENT_FIELD, parents))
                          if values is not None]
            hits: list[VectorHit] = []
            for expression in tenant.filters(*conditions, rows=self.labelled(spec, kinds)):
                hits += [self._hit(partition, hit) for hit in tenant.search(
                    name, expression, query, _HIT_FIELDS, min(top_k + TIE_ROOM, MAX_ROWS), self._search_params)]
            return _once(hits)[:top_k]

    def texts(self, partition: str, refs: Sequence[ChunkRef], spec: ModelSpec) -> dict[ChunkRef, str]:
        with metrics.adapter_call(ADAPTER, "texts"):
            checked_partition(partition)
            wanted = {ref for ref in refs if ref.partition == partition}
            if not wanted:
                return {}
            tenant = self.open(partition)
            name = self.held_in(tenant, spec)
            if name is None:
                return {}
            ids = [chunk_id(partition, ref.kind, family_of(spec), ref.key, ref.n, copied=copied)
                   for ref in wanted for copied in (False, True)]
            found: dict[ChunkRef, str] = {}
            for expression in tenant.filters((ID_FIELD, ids), rows=self.labelled(spec, sorted({ref.kind for ref in wanted}))):
                for row in tenant.query(name, expression, [ID_FIELD, KIND_FIELD, KEY_FIELD, NUMBER_FIELD, TEXT_FIELD]):
                    ref = ChunkRef(partition, row[KIND_FIELD], row[KEY_FIELD], int(row[NUMBER_FIELD]))
                    if ref in wanted and row.get(TEXT_FIELD) and (ref not in found or not is_copied(str(row[ID_FIELD]))):
                        found[ref] = row[TEXT_FIELD]
            return found

    def count(self, partition: str, spec: ModelSpec, kind: Optional[str] = None) -> int:
        with metrics.adapter_call(ADAPTER, "count"):
            checked_partition(partition)
            tenant = self.open(partition)
            name = self.held_in(tenant, spec)
            if name is None:
                return 0
            (expression,) = tenant.filters(rows=self.labelled(spec, None if kind is None else [kind]))
            rows = tenant.query(name, expression, ["count(*)"], limit=None)
            return int(rows[0]["count(*)"]) if rows else 0

    def versions(self, partition: str, spec: ModelSpec, kind: str, keys: Sequence[str]) -> dict[str, Optional[int]]:
        with metrics.adapter_call(ADAPTER, "versions"):
            checked_partition(partition)
            left = list(dict.fromkeys(keys))
            if not left:
                return {}
            tenant = self.open(partition)
            name = self.held_in(tenant, spec)
            found: dict[str, Optional[int]] = {}
            while left and name is not None:
                full = False
                for expression in tenant.filters((KEY_FIELD, left), rows=self.labelled(spec, [kind])):
                    rows = tenant.query(name, expression, [KEY_FIELD, VERSION_FIELD], limit=MAX_ROWS)
                    full = full or len(rows) >= MAX_ROWS
                    for row in rows:
                        found[row[KEY_FIELD]] = max(int(row[VERSION_FIELD]), found.get(row[KEY_FIELD], 0))
                # A full answer may have left items out: those not seen yet are asked for again.
                left = [key for key in left if key not in found] if full else []
            return found

    def holds(self, partition: str, spec: ModelSpec, kind: str, key: str, made_from: str, chunks: int) -> bool:
        with metrics.adapter_call(ADAPTER, "holds"):
            checked_partition(partition)
            if not made_from or not 0 < chunks < MAX_ROWS:
                return False
            tenant = self.open(partition)
            name = self.held_in(tenant, spec)
            if name is None:
                return False
            (expression,) = tenant.filters((KEY_FIELD, [key]), rows=self.labelled(spec, [kind]))
            rows = tenant.query(name, expression, [NUMBER_FIELD, MADE_FROM_FIELD], strong=True)
            numbers = {row[NUMBER_FIELD] for row in rows if row.get(MADE_FROM_FIELD) == made_from}
            return len(rows) == len(numbers) == chunks

    def keys(self, partition: str, kind: str, *, parent: Optional[str] = None) -> dict[str, Optional[str]]:
        with metrics.adapter_call(ADAPTER, "keys"):
            checked_partition(partition)
            if parent is not None and not parent:
                return {}
            tenant = self.open(partition)
            by_type = zilliz_by_type.ByType(tenant)
            found = by_type.keys(kind, parent=parent)
            rows = together(in_filter(KIND_FIELD, [kind]), None if parent is None else in_filter(PARENT_FIELD, [parent]))
            for name in self._our_collections(tenant, by_type.names):
                for row in tenant.every_row(name, rows, [KEY_FIELD, PARENT_FIELD]):
                    found[row[KEY_FIELD]] = row.get(PARENT_FIELD) or None
            return found

    def models(self, partition: str, *, kinds: Optional[Sequence[str]] = None, besides: Sequence[ModelSpec] = ()) -> list[str]:
        """One id for each family, that of any of the models there."""
        with metrics.adapter_call(ADAPTER, "models"):
            checked_partition(partition)
            if kinds is not None and not kinds:
                return []
            tenant = self.open(partition)
            of_kinds = in_filter(KIND_FIELD, list(dict.fromkeys(kinds))) if kinds is not None else None
            found: list[str] = []
            for name in self._our_collections(tenant):
                seen = [family_of(spec) for spec in besides if spec.dims == dims_of(name)]
                while True:
                    unseen = f"not ({in_filter(FAMILY_FIELD, seen)})" if seen else None
                    (expression,) = tenant.filters(rows=together(of_kinds, unseen))
                    rows = tenant.query(name, expression, [FAMILY_FIELD, MODEL_FIELD], limit=1)
                    if not rows:
                        break
                    seen.append(rows[0][FAMILY_FIELD])
                    found.append(rows[0][MODEL_FIELD])
            return sorted(found)

    def describe(self, kind: str, spec: ModelSpec, *, partition: Optional[str] = None) -> Optional[CollectionInfo]:
        """`partition` is required: a collection lives on its customer's cluster."""
        with metrics.adapter_call(ADAPTER, "describe"):
            if partition is None:
                raise ValueError("describe needs the partition whose cluster holds the collection")
            tenant = self.open(partition)
            name = self.held_in(tenant, spec)
            if name is None:
                return None
            (expression,) = tenant.filters(rows=together(self.labelled(spec, [kind]), f"{MODEL_FIELD} == {literal(spec.id)}"))
            rows = tenant.query(name, expression, [MADE_WITH_FIELD], limit=1)
            if not rows:
                return None
            made = json.loads(rows[0][MADE_WITH_FIELD] or "{}")
            return CollectionInfo(kind, spec.id, spec.dims, made.get("revision"), dict(made.get("chunk_params") or {}))
