# genflowly-encoding-library

Chunking, embedding, and hybrid search (words and meaning together) for Python 3.11 and later. The core needs only
`httpx` and `tiktoken`. Every database and vendor is an adapter, and its driver is an extra.

Name the extras you need when you install it, for example `[sqlite]` for the example below.

| Extra | What it adds |
| -- | -- |
| `sqlite` | words, vectors and records in one SQLite file |
| `postgres` | words in Postgres |
| `zilliz` | vectors in Milvus or Zilliz |
| `dynamo`, `s3vectors` | records in DynamoDB, vectors in S3 Vectors |
| `voyage`, `openai` | embedding vendors, over plain HTTPS |
| `onnx` | embedding models that run on this machine |

## A first search

It runs as it is: SQLite in memory, and a stand-in vendor that needs no key and no network.

```python
from encoding_library.adapters.memory import HashVendor
from encoding_library.adapters.sqlite_db import Database
from encoding_library.adapters.sqlite_text import SqliteText
from encoding_library.adapters.sqlite_vectors import SqliteVectors
from encoding_library.core import Doc, EmbedTarget, ModelSpec, Rag, RagConfig, StaticRegistry

db = Database(":memory:")  # or a file's path
model = ModelSpec(id="hash/demo", vendor="hash", name="demo", dims=64, max_tokens=8000, floor=0.3)
rag = Rag(
    RagConfig(), text=SqliteText(db), vectors=SqliteVectors(db), vendors={"hash": HashVendor()},
    registry=StaticRegistry([model]), may_embed=lambda partition, kind: True,
)
rag.register_kind("note", mode="sync")

target = EmbedTarget("hash/demo", key=None)
rag.ingest(Doc("customer-1", "note", "note-1", "Call the dentist on Tuesday", version=1), target=target)

result = rag.search(["customer-1"], "dentist", targets={"customer-1": target})
assert [item.key for item in result.items] == ["note-1"]
assert result.mode == "hybrid"
```

- `partition` (`customer-1`) is whose item it is. A search never leaves the partitions it is given.
- With a real vendor, give its adapter (`adapters.voyage`, `adapters.openai`, `adapters.onnx`) and the customer's key.
- The chunker counts tokens with tiktoken's `gpt2`, which tiktoken downloads on first use.

The full guide is the README in
[encoding-library/](https://github.com/GenFlowly/genai-proxy-service/tree/main/encoding-library). Its section 10 says
what each version changes.
