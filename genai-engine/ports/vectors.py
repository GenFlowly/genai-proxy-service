"""Vectors: chunk embeddings, one collection per embedding model.

A row: {"id": "<item id>#<chunk n>", "account_id", "item_id", "chunk": n,
"data_type", "text", "metadata": {...}, "created_at": ms, "vector": [floats]}.
Search is cosine over L2-normalized vectors; filters as the Mac app's search
(desktop-app/src/search/hybrid.ts): kind (data_types), item, metadata
equality (workspace, vendor, ...) and a created_at window. Cloud: the customer's Zilliz (BYOK,
encoding_library.utils.vector_db). Mac: fp16 blobs in SQLite, brute force.
"""
from typing import Optional, Protocol


class VectorPort(Protocol):
    def upsert(self, model: str, rows: list[dict], *, model_revision: Optional[str] = None,
               chunk_params: Optional[dict] = None) -> int:
        """Rows of one model at one model_revision and chunk parameters
        (graph.embedder.index_params); an index of another revision is refused,
        on the Mac also one of other chunk parameters."""

    def search(self, model: str, vector: list[float], *, account_id: str, top_k: int = 10,
               data_types: Optional[list[str]] = None, item_ids: Optional[list[str]] = None,
               exclude_item_ids: Optional[list[str]] = None, min_score: Optional[float] = None,
               metadata: Optional[dict] = None, since_ms: Optional[int] = None,
               until_ms: Optional[int] = None) -> list[dict]:
        """Rows (without the vector) with "score", best first."""

    def delete(self, model: str, *, account_id: str, item_ids: Optional[list[str]] = None) -> int:
        """Delete an account's rows (all, or those of `item_ids`)."""

    def count(self, model: str, *, account_id: str) -> int: ...
