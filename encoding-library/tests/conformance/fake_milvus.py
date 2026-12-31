"""A Milvus client in memory, for tests of adapters.zilliz: the calls the
adapter makes, behaving as Milvus 2.6 was seen to behave.

* insert does not replace: a second row with the same id is a second row;
* a delete finds the ids of the rows its filter matches, and removes every row
  of those ids in the same physical partition, which a hash of the partition
  key chooses (Milvus uses another hash; here as there, some customers share);
* a schema field missing from a row, a VARCHAR over its size in bytes and a
  vector of another dimension are refused; other fields are dynamic fields;
* a filter is parsed (==, !=, <, <=, >, >=, in [...], like, and, or, not,
  parentheses); a raw line break inside a string literal does not parse;
* a search with another metric than the index's is refused, as is limit 0;
  output fields a row lacks are left out of its entity;
* delete answers {"delete_count": n}, or {} when nothing matched;
* create_collection of an existing name with the same schema does nothing;
  with `most_collections`, one more than that is refused, as by a plan's limit.

`calls` keeps every request as (method, keyword arguments).
"""
import math
import re
import zlib

PHYSICAL_PARTITIONS = 16

_TOKEN = re.compile(r"""\s*(?:
    (?P<string>"(?:[^"\\\n\r]|\\.)*"|'(?:[^'\\\n\r]|\\.)*')
  | (?P<number>-?\d+(?:\.\d+)?)
  | (?P<op>==|!=|<=|>=|<|>|\(|\)|\[|\]|,)
  | (?P<word>[A-Za-z_][A-Za-z0-9_]*)
)""", re.VERBOSE)
_ESCAPES = {"n": "\n", "r": "\r", "t": "\t", '"': '"', "'": "'", "\\": "\\"}


class FakeMilvusError(Exception):
    def __init__(self, message: str, code: int = 1100):
        super().__init__(message)
        self.code = code


def _unescape(body: str) -> str:
    return re.sub(r"\\(.)", lambda m: _ESCAPES.get(m.group(1), m.group(1)), body)


def _tokens(expression: str) -> list[tuple[str, object]]:
    out, position = [], 0
    while position < len(expression):
        if expression[position:].strip() == "":
            break
        match = _TOKEN.match(expression, position)
        if match is None:
            raise FakeMilvusError(f"cannot parse expression at {position}")
        position = match.end()
        if match.group("string") is not None:
            out.append(("value", _unescape(match.group("string")[1:-1])))
        elif match.group("number") is not None:
            text = match.group("number")
            out.append(("value", float(text) if "." in text else int(text)))
        elif match.group("op") is not None:
            out.append(("op", match.group("op")))
        else:
            word = match.group("word")
            out.append(("op", word) if word in ("and", "or", "not", "in", "like") else ("field", word))
    return out


class _Parser:
    """A filter expression as a predicate over a row."""

    def __init__(self, expression: str):
        self._tokens = _tokens(expression)
        self._at = 0

    def parse(self):
        predicate = self._or()
        if self._at != len(self._tokens):
            raise FakeMilvusError("cannot parse expression: trailing input")
        return predicate

    def _peek(self):
        return self._tokens[self._at] if self._at < len(self._tokens) else (None, None)

    def _take(self, kind=None, value=None):
        token = self._peek()
        if token[0] is None or (kind is not None and token[0] != kind) or (value is not None and token[1] != value):
            raise FakeMilvusError("cannot parse expression: unexpected input")
        self._at += 1
        return token[1]

    def _or(self):
        left = self._and()
        while self._peek() == ("op", "or"):
            self._take()
            right = self._and()
            left = (lambda a, b: lambda row: a(row) or b(row))(left, right)
        return left

    def _and(self):
        left = self._not()
        while self._peek() == ("op", "and"):
            self._take()
            right = self._not()
            left = (lambda a, b: lambda row: a(row) and b(row))(left, right)
        return left

    def _not(self):
        if self._peek() == ("op", "not"):
            self._take()
            inner = self._not()
            return lambda row: not inner(row)
        if self._peek() == ("op", "("):
            self._take()
            inner = self._or()
            self._take("op", ")")
            return inner
        return self._comparison()

    def _comparison(self):
        name = self._take("field")
        operator = self._take("op")
        if operator == "in":
            self._take("op", "[")
            values = []
            while self._peek() != ("op", "]"):
                values.append(self._take("value"))
                if self._peek() == ("op", ","):
                    self._take()
            self._take("op", "]")
            return lambda row: name in row and row[name] in values
        value = self._take("value")
        if operator == "like":
            pattern = re.compile("".join(".*" if c == "%" else re.escape(c) for c in value), re.DOTALL)
            return lambda row: isinstance(row.get(name), str) and pattern.fullmatch(row[name]) is not None
        compare = {"==": lambda a, b: a == b, "!=": lambda a, b: a != b, "<": lambda a, b: a < b,
                   "<=": lambda a, b: a <= b, ">": lambda a, b: a > b, ">=": lambda a, b: a >= b}.get(operator)
        if compare is None:
            raise FakeMilvusError("cannot parse expression: unknown operator")
        return lambda row: name in row and type(row[name]) is type(value) and compare(row[name], value)


def _cosine(a, b) -> float:
    dot = sum(x * y for x, y in zip(a, b))
    norms = math.sqrt(sum(x * x for x in a)) * math.sqrt(sum(y * y for y in b))
    return dot / norms if norms else 0.0


class _Collection:
    def __init__(self, name, schema, index_params):
        self.name = name
        self.schema = schema
        self.fields = {f.name: f for f in schema.fields}
        self.primary = next(f.name for f in schema.fields if f.is_primary)
        self.vector = next(f.name for f in schema.fields if "dim" in (f.params or {}))
        self.partition_key = next((f.name for f in schema.fields if f.is_partition_key), None)
        self.metric = next((i.to_dict().get("metric_type") for i in (index_params or ())), None)
        self.rows: list[dict] = []
        self.loaded = True

    def physical_partition(self, row: dict) -> int:
        return zlib.crc32(str(row.get(self.partition_key)).encode("utf-8")) % PHYSICAL_PARTITIONS

    def check(self, row: dict) -> None:
        from pymilvus import DataType

        for name, schema_field in self.fields.items():
            if name not in row:
                raise FakeMilvusError(f"Insert missed an field `{name}`")
            value = row[name]
            if schema_field.dtype == DataType.VARCHAR:
                if not isinstance(value, str):
                    raise FakeMilvusError(f"field {name} is not a string")
                if len(value.encode("utf-8")) > schema_field.params["max_length"]:
                    raise FakeMilvusError(f"length of varchar field {name} exceeds max length")
            elif schema_field.dtype == DataType.INT64:
                if not isinstance(value, int) or isinstance(value, bool):
                    raise FakeMilvusError(f"field {name} is not an integer")
            elif schema_field.dtype == DataType.FLOAT_VECTOR:
                if len(value) != schema_field.params["dim"]:
                    raise FakeMilvusError("the length of float data should divide the dim")
        if not self.schema.enable_dynamic_field and set(row) - set(self.fields):
            raise FakeMilvusError("the collection has no dynamic field")


class FakeMilvus:
    def __init__(self, most_collections=None):
        self.most_collections = most_collections
        self.collections: dict[str, _Collection] = {}
        self.calls: list[tuple[str, dict]] = []

    # --- local calls -----------------------------------------------------------
    def create_schema(self, **kwargs):
        from pymilvus import MilvusClient

        return MilvusClient.create_schema(**kwargs)

    def prepare_index_params(self, **kwargs):
        from pymilvus import MilvusClient

        return MilvusClient.prepare_index_params(**kwargs)

    # --- collections -----------------------------------------------------------
    def list_collections(self, **kwargs):
        self.calls.append(("list_collections", kwargs))
        return list(self.collections)

    def has_collection(self, collection_name, **kwargs):
        self.calls.append(("has_collection", {"collection_name": collection_name, **kwargs}))
        return collection_name in self.collections

    def describe_collection(self, collection_name, **kwargs):
        self.calls.append(("describe_collection", {"collection_name": collection_name, **kwargs}))
        collection = self._collection(collection_name)
        described = collection.schema.to_dict()
        return {"collection_name": collection_name, "description": described["description"],
                "fields": described["fields"], "enable_dynamic_field": described["enable_dynamic_field"],
                "auto_id": described["auto_id"]}

    def create_collection(self, collection_name, schema=None, index_params=None, **kwargs):
        self.calls.append(("create_collection", {"collection_name": collection_name, "schema": schema,
                                                 "index_params": index_params, **kwargs}))
        if schema is None:
            raise FakeMilvusError("a schema is required")
        existing = self.collections.get(collection_name)
        if existing is not None:
            if existing.schema.to_dict() != schema.to_dict():
                raise FakeMilvusError("create duplicate collection with different parameters")
            return
        if self.most_collections is not None and len(self.collections) >= self.most_collections:
            raise FakeMilvusError(f"exceeded the limit number of collections[limit={self.most_collections}]", code=102)
        self.collections[collection_name] = _Collection(collection_name, schema, index_params)

    def drop_collection(self, collection_name, **kwargs):
        self.calls.append(("drop_collection", {"collection_name": collection_name, **kwargs}))
        self.collections.pop(collection_name, None)

    def release_collection(self, collection_name, **kwargs):
        self._collection(collection_name).loaded = False

    def _collection(self, name) -> _Collection:
        try:
            return self.collections[name]
        except KeyError:
            raise FakeMilvusError(f"can't find collection[collection={name}]", code=100) from None

    # --- rows ------------------------------------------------------------------
    def insert(self, collection_name, data, **kwargs):
        self.calls.append(("insert", {"collection_name": collection_name, "data": data, **kwargs}))
        collection = self._collection(collection_name)
        rows = [data] if isinstance(data, dict) else list(data)
        for row in rows:
            collection.check(row)
        collection.rows += [dict(row) for row in rows]
        return {"insert_count": len(rows), "ids": [row[collection.primary] for row in rows]}

    def delete(self, collection_name, filter=None, **kwargs):
        self.calls.append(("delete", {"collection_name": collection_name, "filter": filter, **kwargs}))
        collection = self._collection(collection_name)
        if not filter:
            raise FakeMilvusError("a delete needs a filter")
        matches = _Parser(filter).parse()
        found = [row for row in collection.rows if matches(row)]
        gone = {(collection.physical_partition(row), row[collection.primary]) for row in found}
        collection.rows = [row for row in collection.rows
                           if (collection.physical_partition(row), row[collection.primary]) not in gone]
        return {"delete_count": len(found)} if found else {}

    def query(self, collection_name, filter="", output_fields=None, limit=None, **kwargs):
        self.calls.append(("query", {"collection_name": collection_name, "filter": filter,
                                     "output_fields": output_fields, "limit": limit, **kwargs}))
        collection = self._collection(collection_name)
        if not collection.loaded:
            raise FakeMilvusError("collection not loaded", code=101)
        named = {value for kind, value in _tokens(filter) if kind == "field"} | set(output_fields or ()) - {"*", "count(*)"}
        if named - set(collection.fields) and not collection.schema.enable_dynamic_field:
            raise FakeMilvusError("field not exist")
        matches = _Parser(filter).parse() if filter else (lambda row: True)
        rows = [row for row in collection.rows if matches(row)]
        if output_fields == ["count(*)"]:
            return [{"count(*)": len(rows)}]
        rows = rows if limit is None else rows[:limit]
        if "*" in (output_fields or ()):
            return [dict(row) for row in rows]
        wanted = set(output_fields or collection.fields) | {collection.primary}
        return [{k: v for k, v in row.items() if k in wanted} for row in rows]

    def search(self, collection_name, data, filter="", limit=10, output_fields=None, search_params=None, **kwargs):
        self.calls.append(("search", {"collection_name": collection_name, "data": data, "filter": filter, "limit": limit,
                                      "output_fields": output_fields, "search_params": search_params, **kwargs}))
        collection = self._collection(collection_name)
        if not isinstance(limit, int) or limit <= 0 or limit > 16384:
            raise FakeMilvusError(f"`limit` value {limit} is illegal")
        metric = (search_params or {}).get("metric_type")
        if metric is not None and metric != collection.metric:
            raise FakeMilvusError("metric type not match")
        if collection.metric != "COSINE":
            raise FakeMilvusError("the fake only ranks by cosine")
        dim = collection.fields[collection.vector].params["dim"]
        matches = _Parser(filter).parse() if filter else (lambda row: True)
        rows = [row for row in collection.rows if matches(row)]
        results = []
        for query in data:
            if len(query) != dim:
                raise FakeMilvusError("vector dimension mismatch")
            scored = sorted(((_cosine(query, row[collection.vector]), row) for row in rows),
                            key=lambda pair: (-pair[0], pair[1][collection.primary]))[:limit]
            results.append([{"id": row[collection.primary], "distance": score,
                             "entity": {k: row[k] for k in (output_fields or ()) if k in row}}
                            for score, row in scored])
        return results
