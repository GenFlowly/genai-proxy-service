"""A customer's Zilliz in memory, for the tests of what the engine writes and reads there.

It behaves as Milvus 2.6 does in everything the engine relies on, and tests/test_vector_store_contract.py
holds it to that: the same tests run on it and on a real Milvus. Something new the engine relies on goes
into those tests first."""
import math
import threading
import zlib

from ports.cloud import vectors as cloud_vectors
from tests import row_filter

# What Milvus makes of a collection with a partition key, unless it is told another number.
PARTITIONS = 16


class MilvusError(Exception):
    """What the client raises for a request the server refuses."""


def partition_of(customer_id: str) -> int:
    """The partition a customer's rows are in: customers share them."""
    return zlib.crc32(customer_id.encode()[:100]) % PARTITIONS


class FakeField:
    """A field with the names pymilvus's own schema gives it."""

    def __init__(self, field_name, datatype, is_primary=False, is_partition_key=False, **params):
        self.name = field_name
        self.dtype = datatype
        self.is_primary = is_primary
        self.is_partition_key = is_partition_key
        self.params = params


class FakeSchema:
    def __init__(self, description):
        self.description = description
        self.fields = []

    def add_field(self, **kw):
        self.fields.append(FakeField(**kw))


class FakeIndexParams:
    def add_index(self, **kw):
        pass


def _shape(schema) -> list[tuple]:
    return [(f.name, _type_name(f.dtype), dict(f.params or {}), f.is_partition_key) for f in schema.fields]


def _type_name(datatype) -> str:
    """'VARCHAR' of pymilvus's DataType as of the plain name a test without pymilvus uses."""
    return getattr(datatype, "name", datatype)


def _cosine(a, b) -> float:
    lengths = math.hypot(*a) * math.hypot(*b)
    return sum(x * y for x, y in zip(a, b)) / lengths if lengths else 0.0


class _Pages:
    """What query_iterator answers."""

    def __init__(self, rows: list[dict], size: int):
        self._rows, self._size = rows, size

    def next(self) -> list[dict]:
        page, self._rows = self._rows[:self._size], self._rows[self._size:]
        return page

    def close(self) -> None:
        self._rows = []


class FakeMilvus:
    """`collections` holds each one's rows, which a test may put there itself; a collection without a
    `schema` takes any row.

    `lagging`: a read misses the last insert, as one can that doesn't ask for strong consistency.
    `doubles`: Milvus holds a second row under an id that is there. The engine must never write one, so
    here that is an error unless a test asks for what Milvus does."""

    # The rows a query with a limit reaches, and the most hits a search answers.
    QUERY_WINDOW = 16_384

    def __init__(self, lagging: bool = False, doubles: bool = False):
        self.lagging = lagging
        self.doubles = doubles
        self.last_insert: set[tuple] = set()
        self.collections: dict[str, dict] = {}
        self.calls: list[tuple] = []
        self._lock = threading.RLock()

    def create_schema(self, auto_id, enable_dynamic_field, description):
        return FakeSchema(description)

    def prepare_index_params(self):
        return FakeIndexParams()

    # --- collections --------------------------------------------------------------
    def list_collections(self):
        return sorted(self.collections)

    def has_collection(self, collection_name):
        return collection_name in self.collections

    def describe_collection(self, collection_name):
        return {"description": self._held(collection_name)["description"]}

    def create_collection(self, collection_name, schema=None, index_params=None):
        with self._lock:
            there = self.collections.get(collection_name)
            if there is None:
                self.collections[collection_name] = {"description": schema.description, "rows": {}, "schema": schema,
                                                     "fields": [f.name for f in schema.fields]}
            elif there.get("schema") is None or _shape(there["schema"]) != _shape(schema):
                raise MilvusError("create duplicate collection with different parameters")

    def drop_collection(self, collection_name):
        self.collections.pop(collection_name, None)

    def _held(self, name: str) -> dict:
        if name not in self.collections:
            raise MilvusError(f"can't find collection[collection={name}]")
        return self.collections[name]

    # --- rows ---------------------------------------------------------------------
    @staticmethod
    def _key(row) -> tuple:
        """What a delete goes by: the partition and the row's id."""
        return partition_of(row["customer_id"]), row["id"]

    @staticmethod
    def _check(schema, row: dict) -> None:
        for field in schema.fields:
            if field.name not in row:
                raise MilvusError(f"Insert missed an field `{field.name}` to collection without set nullable==true or set default_value")
            value, kind = row[field.name], _type_name(field.dtype)
            if kind == "VARCHAR":
                if not isinstance(value, str):
                    raise MilvusError(f"The Input data type is inconsistent with defined schema, field `{field.name}`")
                if len(value.encode()) > field.params["max_length"]:
                    raise MilvusError(f"length of varchar field {field.name} exceeds max length")
            elif kind == "INT64" and (not isinstance(value, int) or isinstance(value, bool)):
                raise MilvusError(f"The Input data type is inconsistent with defined schema, field `{field.name}`")
            elif kind == "FLOAT_VECTOR" and len(value) != field.params["dim"]:
                raise MilvusError(f"the length of field `{field.name}` isn't its dimension")

    def insert(self, collection_name, data):
        with self._lock:
            held = self._held(collection_name)
            rows, schema = held["rows"], held.get("schema")
            data = [data] if isinstance(data, dict) else list(data)
            for row in data if schema is not None else ():
                self._check(schema, row)
            there = {(row["customer_id"], row["id"]) for row in rows.values()}
            for row in data:
                mine = (row["customer_id"], row["id"])
                if mine in there and not self.doubles:
                    raise AssertionError(f"Milvus would hold {row['id']} twice")
                there.add(mine)
                name = row["id"] if row["id"] not in rows else mine
                rows[name if name not in rows else (*mine, len(rows))] = dict(row)
            self.last_insert = {self._key(row) for row in data}
            self.calls.append(("insert", collection_name, len(data)))
            return {"insert_count": len(data)}

    def delete(self, collection_name, filter=None):
        with self._lock:
            rows = self._held(collection_name)["rows"]
            matches = [self._key(row) for row in rows.values() if row_filter.matches(row, filter)]
            gone = set(matches)
            for name in [name for name, row in rows.items() if self._key(row) in gone]:
                del rows[name]
            self.calls.append(("delete", collection_name, filter))
            return {"delete_count": len(matches)}

    def _matching(self, collection_name: str, filter, consistency_level=None) -> list[dict]:
        rows = self._held(collection_name)["rows"].values()
        unseen = self.last_insert if self.lagging and consistency_level != "Strong" else ()
        return sorted((r for r in rows if self._key(r) not in unseen and row_filter.matches(r, filter)), key=lambda r: r["id"])

    @staticmethod
    def _fields(row: dict, wanted) -> dict:
        return dict(row) if "*" in wanted else {k: v for k, v in row.items() if k in wanted}

    def query(self, collection_name, filter=None, output_fields=None, limit=None, offset=0, consistency_level=None,
              reduce_stop_for_best=False):
        """The rows with the smallest ids first. With `reduce_stop_for_best` an answer can hold fewer than
        `limit` though more are there, so here it does."""
        with self._lock:
            if limit is not None and offset + limit > self.QUERY_WINDOW:
                raise MilvusError(f"invalid max query result window, (offset+limit) should be in range [1, {self.QUERY_WINDOW}]")
            rows = self._matching(collection_name, filter, consistency_level)
            if output_fields == ["count(*)"]:
                return [{"count(*)": len(rows)}]
            rows = list({self._key(row): row for row in rows}.values())
            if limit is not None:
                rows = rows[offset:offset + (max(1, limit - 1) if reduce_stop_for_best else limit)]
            return [self._fields(row, {*(output_fields or ["*"]), "id"}) for row in rows]

    def query_iterator(self, collection_name, batch_size=1000, filter=None, output_fields=None):
        with self._lock:
            return _Pages([self._fields(r, {*(output_fields or ["*"]), "id"}) for r in self._matching(collection_name, filter, "Strong")],
                          batch_size)

    def search(self, collection_name, data, filter=None, limit=10, output_fields=None, search_params=None):
        """The nearest first; a hit's `entity` has the fields asked for."""
        with self._lock:
            if not 0 < limit <= self.QUERY_WINDOW:
                raise MilvusError(f"topk [{limit}] is invalid, it should be in range [1, {self.QUERY_WINDOW}]")
            if (search_params or {}).get("metric_type", "COSINE") != "COSINE":
                raise MilvusError("metric type not match")
            rows = {self._key(row): row for row in self._matching(collection_name, filter)}.values()
            hits = [{"id": r["id"], "distance": _cosine(data[0], r["vector"]), "entity": self._fields(r, output_fields or ())} for r in rows]
            return [sorted(hits, key=lambda h: -h["distance"])[:limit]]


def fake_vectors(client: FakeMilvus) -> cloud_vectors.ZillizVectors:
    return cloud_vectors.ZillizVectors(client_for=lambda customer_id: client)
