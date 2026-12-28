"""A customer's Zilliz in memory, for the tests of what the engine writes there."""
from ports.cloud import vectors as cloud_vectors
from tests import row_filter


class FakeField:
    def __init__(self, **kw):
        self.name = kw["field_name"]
        self.is_partition_key = kw.get("is_partition_key", False)


class FakeSchema:
    def __init__(self, description):
        self.description = description
        self.fields = []

    def add_field(self, **kw):
        self.fields.append(FakeField(**kw))


class FakeIndexParams:
    def add_index(self, **kw):
        pass


class FakeMilvus:
    """Collections as dicts of rows by id: rows that share an id are one, as
    Milvus deletes them. `lagging`: a query misses the last insert, as one can
    that doesn't ask for strong consistency."""

    def __init__(self, lagging: bool = False):
        self.lagging = lagging
        self.last_insert: set[str] = set()
        self.collections: dict[str, dict] = {}
        self.calls: list[tuple] = []

    def create_schema(self, auto_id, enable_dynamic_field, description):
        return FakeSchema(description)

    def prepare_index_params(self):
        return FakeIndexParams()

    # --- metadata -----------------------------------------------------------------
    def list_collections(self):
        return sorted(self.collections)

    def has_collection(self, name):
        return name in self.collections

    def describe_collection(self, name):
        return {"description": self.collections[name]["description"]}

    def create_collection(self, collection_name, schema=None, index_params=None):
        self.collections[collection_name] = {"description": schema.description, "rows": {},
                                             "fields": [f.name for f in schema.fields]}

    # --- rows ---------------------------------------------------------------------------
    def insert(self, collection_name, data):
        rows = self.collections[collection_name]["rows"]
        for row in data:
            if row["id"] in rows:
                raise AssertionError(f"Milvus would hold {row['id']} twice")
            rows[row["id"]] = dict(row)
        self.last_insert = {row["id"] for row in data}
        self.calls.append(("insert", collection_name, len(data)))
        return {"insert_count": len(data)}

    def delete(self, collection_name, filter=None):
        rows = self.collections[collection_name]["rows"]
        gone = [rid for rid, row in rows.items() if row_filter.matches(row, filter)]
        for rid in gone:
            del rows[rid]
        self.calls.append(("delete", collection_name, filter))
        return {"delete_count": len(gone)}

    def query(self, collection_name, filter=None, output_fields=None, limit=1000, offset=0, consistency_level=None):
        unseen = self.last_insert if self.lagging and consistency_level != "Strong" else ()
        rows = [r for rid, r in self.collections[collection_name]["rows"].items()
                if rid not in unseen and row_filter.matches(r, filter)]
        rows.sort(key=lambda r: r["id"])
        return [{k: v for k, v in r.items() if output_fields is None or k in (*output_fields, "id")}
                for r in rows[offset:offset + limit]]

    def search(self, collection_name, data, filter=None, limit=10, output_fields=None):
        """The nearest by dot product."""
        rows = self.query(collection_name, filter, limit=len(self.collections[collection_name]["rows"]))
        hits = [{"id": r["id"], "distance": sum(a * b for a, b in zip(data[0], r["vector"])), "entity": r} for r in rows]
        return [sorted(hits, key=lambda h: -h["distance"])[:limit]]


def fake_vectors(client: FakeMilvus) -> cloud_vectors.ZillizVectors:
    return cloud_vectors.ZillizVectors(client_for=lambda customer_id: client)
