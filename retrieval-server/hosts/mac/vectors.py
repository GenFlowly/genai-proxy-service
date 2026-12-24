"""Vectors in the SQLite file: one table per embedding model, fp16 blobs,
searched by brute-force cosine over an in-memory float32 matrix per account
(2.5 ms per query at 100k x 384 measured on this Mac).

A collection's row in `vector_collections` carries the model's
`model_revision` and the chunker's parameters, the names a Zilliz collection's
description carries in the cloud (graph.embedder.index_params). Each vector
row remembers whether the sidecar has pushed it to the account's own vector
DB (`pushed`, hosts/mac/sync/vectors.py); a rewritten row is unpushed again.
"""
import hashlib
import json
import threading
import time
from typing import Optional

import numpy as np

_ROW_COLUMNS = "id, item_id, chunk, data_type, text, metadata, created_at, vector"


def table_for(model: str) -> str:
    return "vec_" + hashlib.sha256(model.encode()).hexdigest()[:16]


def _row(account_id: str, raw, with_vector: bool = False) -> dict:
    row = {"id": raw[0], "account_id": account_id, "item_id": raw[1], "chunk": raw[2], "data_type": raw[3],
           "text": raw[4], "metadata": json.loads(raw[5] or "{}"), "created_at": raw[6]}
    if with_vector:
        row["vector"] = np.frombuffer(raw[7], dtype=np.float16).astype(np.float32).tolist()
    return row


class SqliteVectors:
    def __init__(self, db):
        self.db = db
        self._lock = threading.Lock()
        self._loaded: dict[tuple[str, str], dict] = {}
        self._generation: dict[tuple[str, str], int] = {}
        self._epoch = 0
        self._ensure_pushed_column()

    def _ensure_pushed_column(self) -> None:
        """Tables made before the push mark existed get the column; nothing in them was pushed."""
        conn = self.db.conn()
        tables = [r[0] for r in conn.execute("SELECT table_name FROM vector_collections").fetchall()]
        missing = [t for t in tables if "pushed" not in {c[1] for c in conn.execute(f"PRAGMA table_info({t})").fetchall()}]
        if not missing:
            return

        def add(conn):
            for table in missing:
                conn.execute(f"ALTER TABLE {table} ADD COLUMN pushed INTEGER NOT NULL DEFAULT 0")

        self.db.write(add)

    def ensure_collection(self, model: str, dim: int, model_revision: Optional[str] = None,
                          chunk_params: Optional[dict] = None) -> str:
        """The model's table. An index is one model at one revision with one set
        of chunk parameters: anything else is refused, never mixed in."""
        table = table_for(model)
        params = json.dumps(chunk_params or {}, sort_keys=True)

        def create(conn):
            row = conn.execute("SELECT dim, model_revision, chunk_params FROM vector_collections WHERE model = ?",
                               (model,)).fetchone()
            if row is not None:
                if int(row[0]) != dim:
                    raise ValueError(f"{model} holds {row[0]}-dimension vectors, not {dim}")
                if row[1] != model_revision:
                    raise ValueError(f"{model} is indexed at revision {row[1]}, not {model_revision}")
                if json.dumps(json.loads(row[2] or "{}"), sort_keys=True) != params:
                    raise ValueError(f"{model} is indexed with other chunk parameters")
                return
            conn.execute("INSERT INTO vector_collections (model, table_name, dim, model_revision, chunk_params)"
                         " VALUES (?, ?, ?, ?, ?)", (model, table, dim, model_revision, params))
            conn.execute(f"""CREATE TABLE {table} (
                id         TEXT NOT NULL,
                account_id TEXT NOT NULL,
                item_id    TEXT NOT NULL,
                chunk      INTEGER NOT NULL,
                data_type  TEXT,
                text       TEXT,
                metadata   TEXT,
                created_at INTEGER NOT NULL,
                vector     BLOB NOT NULL,
                pushed     INTEGER NOT NULL DEFAULT 0,
                PRIMARY KEY (account_id, id)
            )""")
            conn.execute(f"CREATE INDEX {table}_by_account ON {table} (account_id, item_id)")

        self.db.write(create)
        return table

    def collection(self, model: str) -> Optional[dict]:
        row = self.db.conn().execute("SELECT table_name, dim, model_revision, chunk_params FROM vector_collections"
                                     " WHERE model = ?", (model,)).fetchone()
        if row is None:
            return None
        return {"table": row[0], "dim": row[1], "model_revision": row[2], "chunk_params": json.loads(row[3] or "{}")}

    def models(self) -> list[str]:
        return [r[0] for r in self.db.conn().execute("SELECT model FROM vector_collections ORDER BY model").fetchall()]

    def _forget(self, model: str, account_id: Optional[str] = None) -> None:
        with self._lock:
            keys = {k for k in list(self._loaded) + list(self._generation)
                    if k[0] == model and (account_id is None or k[1] == account_id)}
            if account_id is not None:
                keys.add((model, account_id))
            for key in keys:
                self._loaded.pop(key, None)
                self._generation[key] = self._generation.get(key, 0) + 1

    def forget_all(self) -> None:
        """Drop every cached matrix: after a partition is attached or removed."""
        with self._lock:
            for key in set(self._loaded) | set(self._generation):
                self._loaded.pop(key, None)
                self._generation[key] = self._generation.get(key, 0) + 1
            self._epoch = self._epoch + 1

    def upsert(self, model, rows, *, model_revision: Optional[str] = None, chunk_params: Optional[dict] = None):
        if not rows:
            return 0
        dim = len(rows[0]["vector"])
        table = self.ensure_collection(model, dim, model_revision, chunk_params)
        now = int(time.time() * 1000)

        def write(conn):
            for row in rows:
                vector = np.asarray(row["vector"], dtype=np.float32)
                if vector.shape != (dim,):
                    raise ValueError("every vector of a batch has the collection's dimension")
                conn.execute(
                    f"INSERT INTO {table} (id, account_id, item_id, chunk, data_type, text, metadata, created_at,"
                    f" vector, pushed) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0) ON CONFLICT (account_id, id) DO UPDATE SET"
                    f" item_id = excluded.item_id, chunk = excluded.chunk,"
                    f" data_type = excluded.data_type, text = excluded.text, metadata = excluded.metadata,"
                    f" vector = excluded.vector, pushed = 0",
                    (row["id"], row["account_id"], row["item_id"], int(row["chunk"]), row.get("data_type"),
                     row.get("text"), json.dumps(row.get("metadata") or {}), int(row.get("created_at") or now),
                     vector.astype(np.float16).tobytes()))

        self.db.write(write)
        for account in {r["account_id"] for r in rows}:
            self._forget(model, account)
        return len(rows)

    # --- the push to the account's vector DB (hosts/mac/sync/vectors.py) -------------
    def unpushed(self, model: str, *, account_id: str, limit: int, data_types: Optional[list[str]] = None) -> list[dict]:
        """An account's rows not yet pushed (of `data_types` when given), oldest chunk first, vectors included."""
        info = self.collection(model)
        if info is None:
            return []
        where, params = "account_id = ? AND pushed = 0", [account_id]
        if data_types is not None:
            where += f" AND data_type IN ({','.join('?' * len(data_types))})"
            params += list(data_types)
        rows = self.db.conn().execute(
            f"SELECT {_ROW_COLUMNS} FROM {info['table']} WHERE {where} ORDER BY created_at, id LIMIT ?",
            (*params, limit)).fetchall()
        return [_row(account_id, r, with_vector=True) for r in rows]

    def unpushed_count(self, model: str, *, account_id: str) -> int:
        info = self.collection(model)
        if info is None:
            return 0
        return self.db.conn().execute(f"SELECT COUNT(*) FROM {info['table']} WHERE account_id = ? AND pushed = 0",
                                      (account_id,)).fetchone()[0]

    def mark_pushed(self, model: str, *, account_id: str, ids: list[str]) -> int:
        info = self.collection(model)
        if info is None or not ids:
            return 0

        def mark(conn):
            marked = 0
            for chunk_id in ids:
                marked += conn.execute(f"UPDATE {info['table']} SET pushed = 1 WHERE account_id = ? AND id = ?",
                                       (account_id, chunk_id)).rowcount
            return marked

        return self.db.write(mark)

    def _matrix(self, model: str, account_id: str) -> Optional[dict]:
        key = (model, account_id)
        with self._lock:
            hit = self._loaded.get(key)
            generation = (self._generation.get(key, 0), self._epoch)
        if hit is not None:
            return hit
        info = self.collection(model)
        if info is None:
            return None
        rows = self.db.conn().execute(
            f"SELECT {_ROW_COLUMNS} FROM {info['table']} WHERE account_id = ? ORDER BY id", (account_id,)).fetchall()
        dim = info["dim"]
        matrix = np.zeros((len(rows), dim), dtype=np.float32)
        for i, row in enumerate(rows):
            matrix[i] = np.frombuffer(row[7], dtype=np.float16).astype(np.float32)
        loaded = {"matrix": matrix, "rows": [_row(account_id, r) for r in rows]}
        with self._lock:
            if (self._generation.get(key, 0), self._epoch) == generation:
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
