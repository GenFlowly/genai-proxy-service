"""Vectors in the SQLite file: one table per embedding model, fp16 blobs,
searched by brute-force cosine over an in-memory float32 matrix per account
(2.5 ms per query at 100k x 384 measured on this Mac).
"""
import hashlib
import json
import threading
import time
from typing import Optional

import numpy as np


def table_for(model: str) -> str:
    return "vec_" + hashlib.sha256(model.encode()).hexdigest()[:16]


class SqliteVectors:
    def __init__(self, db):
        self.db = db
        self._lock = threading.Lock()
        self._loaded: dict[tuple[str, str], dict] = {}

    def ensure_collection(self, model: str, dim: int, revision: Optional[str] = None,
                          chunk_params: Optional[dict] = None) -> str:
        table = table_for(model)

        def create(conn):
            row = conn.execute("SELECT dim, revision, chunk_params FROM vector_collections WHERE model = ?",
                               (model,)).fetchone()
            if row is not None:
                if int(row[0]) != dim:
                    raise ValueError(f"{model} holds {row[0]}-dimension vectors, not {dim}")
                return
            conn.execute("INSERT INTO vector_collections (model, table_name, dim, revision, chunk_params)"
                         " VALUES (?, ?, ?, ?, ?)", (model, table, dim, revision, json.dumps(chunk_params or {})))
            conn.execute(f"""CREATE TABLE {table} (
                id         TEXT PRIMARY KEY,
                account_id TEXT NOT NULL,
                item_id    TEXT NOT NULL,
                chunk      INTEGER NOT NULL,
                data_type  TEXT,
                text       TEXT,
                metadata   TEXT,
                created_at INTEGER NOT NULL,
                vector     BLOB NOT NULL
            )""")
            conn.execute(f"CREATE INDEX {table}_by_account ON {table} (account_id, item_id)")

        self.db.write(create)
        return table

    def collection(self, model: str) -> Optional[dict]:
        row = self.db.conn().execute("SELECT table_name, dim, revision, chunk_params FROM vector_collections"
                                     " WHERE model = ?", (model,)).fetchone()
        if row is None:
            return None
        return {"table": row[0], "dim": row[1], "revision": row[2], "chunk_params": json.loads(row[3] or "{}")}

    def _forget(self, model: str, account_id: Optional[str] = None) -> None:
        with self._lock:
            for key in [k for k in self._loaded if k[0] == model and (account_id is None or k[1] == account_id)]:
                del self._loaded[key]

    def upsert(self, model, rows):
        if not rows:
            return 0
        dim = len(rows[0]["vector"])
        table = self.ensure_collection(model, dim)
        now = int(time.time() * 1000)

        def write(conn):
            for row in rows:
                vector = np.asarray(row["vector"], dtype=np.float32)
                if vector.shape != (dim,):
                    raise ValueError("every vector of a batch has the collection's dimension")
                conn.execute(
                    f"INSERT INTO {table} (id, account_id, item_id, chunk, data_type, text, metadata, created_at,"
                    f" vector) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (id) DO UPDATE SET"
                    f" account_id = excluded.account_id, item_id = excluded.item_id, chunk = excluded.chunk,"
                    f" data_type = excluded.data_type, text = excluded.text, metadata = excluded.metadata,"
                    f" vector = excluded.vector",
                    (row["id"], row["account_id"], row["item_id"], int(row["chunk"]), row.get("data_type"),
                     row.get("text"), json.dumps(row.get("metadata") or {}), int(row.get("created_at") or now),
                     vector.astype(np.float16).tobytes()))

        self.db.write(write)
        for account in {r["account_id"] for r in rows}:
            self._forget(model, account)
        return len(rows)

    def _matrix(self, model: str, account_id: str) -> Optional[dict]:
        key = (model, account_id)
        with self._lock:
            hit = self._loaded.get(key)
        if hit is not None:
            return hit
        info = self.collection(model)
        if info is None:
            return None
        rows = self.db.conn().execute(
            f"SELECT id, item_id, chunk, data_type, text, metadata, created_at, vector FROM {info['table']}"
            f" WHERE account_id = ? ORDER BY id", (account_id,)).fetchall()
        dim = info["dim"]
        matrix = np.zeros((len(rows), dim), dtype=np.float32)
        for i, row in enumerate(rows):
            matrix[i] = np.frombuffer(row[7], dtype=np.float16).astype(np.float32)
        loaded = {
            "matrix": matrix,
            "rows": [{"id": r[0], "account_id": account_id, "item_id": r[1], "chunk": r[2], "data_type": r[3],
                      "text": r[4], "metadata": json.loads(r[5] or "{}"), "created_at": r[6]} for r in rows],
        }
        with self._lock:
            self._loaded[key] = loaded
        return loaded

    def search(self, model, vector, *, account_id, top_k=10, data_types=None, item_ids=None,
               exclude_item_ids=None, min_score=None, metadata=None, since_ms=None, until_ms=None):
        loaded = self._matrix(model, account_id)
        if loaded is None or not loaded["rows"]:
            return []
        query = np.asarray(vector, dtype=np.float32)
        norm = float(np.linalg.norm(query))
        if norm == 0.0:
            return []
        scores = loaded["matrix"] @ (query / norm)
        keep = np.ones(len(loaded["rows"]), dtype=bool)
        wanted_types = set(data_types) if data_types else None
        wanted_items = set(item_ids) if item_ids else None
        excluded = set(exclude_item_ids or ())
        if wanted_types or wanted_items or excluded or metadata or since_ms is not None or until_ms is not None:
            for i, row in enumerate(loaded["rows"]):
                if ((wanted_types and row["data_type"] not in wanted_types)
                        or (wanted_items and row["item_id"] not in wanted_items)
                        or row["item_id"] in excluded
                        or (metadata and any(row["metadata"].get(k) != v for k, v in metadata.items()))
                        or (since_ms is not None and row["created_at"] < since_ms)
                        or (until_ms is not None and row["created_at"] > until_ms)):
                    keep[i] = False
        if min_score is not None:
            keep &= scores >= min_score
        candidates = np.flatnonzero(keep)
        if candidates.size == 0:
            return []
        order = candidates[np.argsort(-scores[candidates], kind="stable")][:top_k]
        return [{**loaded["rows"][i], "score": float(scores[i])} for i in order]

    def delete(self, model, *, account_id, item_ids=None):
        info = self.collection(model)
        if info is None:
            return 0

        def delete(conn):
            if item_ids is None:
                return conn.execute(f"DELETE FROM {info['table']} WHERE account_id = ?", (account_id,)).rowcount
            removed = 0
            for item in item_ids:
                removed += conn.execute(f"DELETE FROM {info['table']} WHERE account_id = ? AND item_id = ?",
                                        (account_id, item)).rowcount
            return removed

        removed = self.db.write(delete)
        self._forget(model, account_id)
        return removed

    def count(self, model, *, account_id):
        info = self.collection(model)
        if info is None:
            return 0
        return self.db.conn().execute(f"SELECT COUNT(*) FROM {info['table']} WHERE account_id = ?",
                                      (account_id,)).fetchone()[0]
