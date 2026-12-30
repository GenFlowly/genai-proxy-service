"""Collections and rows as the cloud engine once wrote them, for the Mac's push and for a new embedding model.
No host writes them any more, and customers' clusters hold them: nothing here may change."""
import hashlib
import json

GROUP_FIELDS = {"conversation": "conversation_key", "memory": "memory_key", "instructions": "instruction_key"}


def collection(client, token: str, model_name: str, dims: int):
    """The schema and the index of a kind's collection."""
    from encoding_library.utils.model_registry import build_collection_description
    from pymilvus import DataType

    description = {**json.loads(build_collection_description("voyage", model_name, dims)),
                   "model_revision": None, "chunk_params": {"chunker": "paragraph-pack/v1"}}
    schema = client.create_schema(auto_id=False, enable_dynamic_field=True, description=json.dumps(description, sort_keys=True))
    schema.add_field(field_name="id", datatype=DataType.VARCHAR, max_length=256, is_primary=True)
    schema.add_field(field_name="vector", datatype=DataType.FLOAT_VECTOR, dim=dims)
    schema.add_field(field_name="note_value", datatype=DataType.VARCHAR, max_length=65535)
    schema.add_field(field_name="title", datatype=DataType.VARCHAR, max_length=512)
    schema.add_field(field_name=GROUP_FIELDS[token], datatype=DataType.VARCHAR, max_length=256)
    if token == "conversation":
        schema.add_field(field_name="message_key", datatype=DataType.VARCHAR, max_length=256)
    if token == "instructions":
        schema.add_field(field_name="version", datatype=DataType.INT64)
        schema.add_field(field_name="category", datatype=DataType.VARCHAR, max_length=256)
    schema.add_field(field_name="client", datatype=DataType.VARCHAR, max_length=100)
    schema.add_field(field_name="created_at", datatype=DataType.VARCHAR, max_length=64)
    schema.add_field(field_name="customer_id", datatype=DataType.VARCHAR, max_length=64, is_partition_key=True)
    index = client.prepare_index_params()
    index.add_index(field_name="vector", index_type="AUTOINDEX", metric_type="COSINE")
    return schema, index


def record(kind: str, key: str, n: int, vector: list[float], customer_id: str) -> dict:
    """The row of a chunk of an item titled "T" in version 2, with "chunk <n>" as its text."""
    owner = hashlib.sha256(customer_id.encode()).hexdigest()[:16]
    row = {"id": f"{owner}:{'part:' if kind == 'part' else ''}{key}_{n}", "customer_id": customer_id, "vector": vector,
           "note_value": f"chunk {n}", "title": "T", "client": "MAC_APP", "created_at": "2026-12-01T10:00:00Z"}
    return {**row, **{
        "conversation": {"conversation_key": "conv-1", "message_key": key},
        "memory": {"memory_key": key},
        "instruction": {"instruction_key": key, "version": 2, "category": ""},
        "part": {"instruction_key": "", "part_key": key, "version": 2, "category": ""},
    }[kind]}
