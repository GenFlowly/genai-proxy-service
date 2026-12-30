"""Collections and rows as the cloud's earlier writers left them: the pipeline's Lambdas, and the engine for the
Mac's push and for a new embedding model. No host writes them any more, and customers' clusters hold them: nothing
here may change."""
import hashlib
import json

GROUP_FIELDS = {"conversation": "conversation_key", "memory": "memory_key", "instructions": "instruction_key"}
# A part's rows lie among the instructions'.
TOKENS = {"conversation": "conversation", "memory": "memory", "instruction": "instructions", "part": "instructions"}


def _described(vendor: str, model_name: str, dims: int) -> dict:
    return {"v": 1, "model_type": vendor, "model_name": model_name, "dim": dims}


def _shape(client, token: str, dims: int, description: str):
    from pymilvus import DataType

    schema = client.create_schema(auto_id=False, enable_dynamic_field=True, description=description)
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


def collection(client, token: str, model_name: str, dims: int):
    """The schema and the index of a kind's collection as the engine made it."""
    description = {**_described("voyage", model_name, dims), "model_revision": None,
                   "chunk_params": {"chunker": "paragraph-pack/v1"}}
    return _shape(client, token, dims, json.dumps(description, sort_keys=True))


def lambda_description(model_name: str, dims: int, vendor: str = "voyage") -> str:
    return json.dumps(_described(vendor, model_name, dims))


def lambda_collection(client, kind: str, dims: int, description: str = ""):
    """The schema and the index of a kind's collection as the Lambdas made it."""
    return _shape(client, TOKENS[kind], dims, description)


def lambda_collection_name(kind: str, model_name: str) -> str:
    return f"{TOKENS[kind]}_{model_name.replace('-', '_')}"


def lambda_write(client, kind: str, model_name: str, dims: int, rows: list[dict], vendor: str = "voyage") -> str:
    """The rows in the kind's collection, which is made when it is missing."""
    name = lambda_collection_name(kind, model_name)
    if not client.has_collection(name):
        schema, index = lambda_collection(client, kind, dims, lambda_description(model_name, dims, vendor))
        client.create_collection(collection_name=name, schema=schema, index_params=index)
    client.insert(collection_name=name, data=rows)
    return name


def _owner(customer_id: str) -> str:
    return hashlib.sha256(customer_id.encode()).hexdigest()[:16]


def _fit(value, max_bytes: int) -> str:
    return (value or "").encode()[:max_bytes].decode(errors="ignore")


def lambda_rows(kind: str, key: str, chunks, *, customer_id: str, title, client: str, created_at: str, first: int = 0,
                parent: str = "", version=None, category=None) -> list[dict]:
    """The rows the Lambdas made of an item's (text, vector) chunks, numbered from `first`."""
    fields = {
        "conversation": {"conversation_key": parent, "message_key": key},
        "memory": {"memory_key": key},
        "instruction": {"instruction_key": key, "version": version, "category": _fit(category, 256)},
        "part": {"instruction_key": "", "part_key": key, "version": version, "category": ""},
    }[kind]
    return [{"id": f"{_owner(customer_id)}:{'part:' if kind == 'part' else ''}{key}_{first + n}", "customer_id": customer_id,
             "vector": vector, "note_value": _fit(text, 65535), "title": _fit(title, 512), "client": _fit(client, 100),
             "created_at": created_at, **fields} for n, (text, vector) in enumerate(chunks)]


def lambda_text(kind: str, item: dict) -> str:
    """What the Lambdas embedded of an item the proxy sent."""
    if kind == "conversation":
        return item["text"]
    if kind == "memory":
        return item["memory_value"]
    if kind == "part":
        return f"{item['name']}\n\n{item['text']}" if item["name"] else item["text"]
    header = "\n".join(part for part in (item.get("name"), item.get("category"), ", ".join(item.get("tags") or ())) if part)
    return f"{header}\n\n{item['instructions']}" if header else item["instructions"]


def record(kind: str, key: str, n: int, vector: list[float], customer_id: str) -> dict:
    """The row of a chunk of an item titled "T" in version 2, with "chunk <n>" as its text."""
    row = {"id": f"{_owner(customer_id)}:{'part:' if kind == 'part' else ''}{key}_{n}", "customer_id": customer_id, "vector": vector,
           "note_value": f"chunk {n}", "title": "T", "client": "MAC_APP", "created_at": "2026-12-01T10:00:00Z"}
    return {**row, **{
        "conversation": {"conversation_key": "conv-1", "message_key": key},
        "memory": {"memory_key": key},
        "instruction": {"instruction_key": key, "version": 2, "category": ""},
        "part": {"instruction_key": "", "part_key": key, "version": 2, "category": ""},
    }[kind]}
