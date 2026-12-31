"""Vectors in a SQLite file: one table per embedding model, each vector a
float16 blob, searched by brute-force cosine over a float32 matrix cached per
(model, partition) (3.5 ms per query at 100k x 384 measured on an M-series Mac).

`rag_vector_collections` records, per (model, kind), the model's dimensions,
its revision and the chunk parameters of the first write. A later write with
another revision or chunking is counted (COLLECTION_PARAM_MISMATCH) and
stored; another dimension is a ValueError.

Every write to a (model, partition) puts a new random stamp beside its rows,
in the same transaction. A search reads the stamp first and uses a cached
matrix only when it was read under that stamp, so a vector that another
instance or another process deleted is not found again. Rows without a stamp
are never cached. forget_all() drops the matrices whatever their stamps (the
host attached or removed a partition's file under this handle).

Vectors are stored as given, in float16: a unit vector's cosine differs from
the float32 one by less than 1e-3, and one with a value float16 cannot hold
is a ValueError.
"""
import hashlib
import json
import logging
import re
import secrets
import threading
from typing import Callable, Mapping, Optional, Sequence

from encoding_library.adapters.sqlite_db import SqliteDatabase, overwriting
from encoding_library.core import metrics
from encoding_library.core.index.vectors import COSINE_STEPS, CurrentText
from encoding_library.core.registry import ModelSpec
from encoding_library.core.types import ChunkRef, CollectionInfo, VectorHit, VectorRow

logger = logging.getLogger(__name__)

ADAPTER = "sqlite_vectors"
COLLECTIONS_TABLE = "rag_vector_collections"
STAMPS_TABLE = "rag_vector_stamps"
TABLE_PREFIX = "rag_vec_"
MISMATCH_REVISION = "revision"
MISMATCH_CHUNK_PARAMS = "chunk_params"

_IDENTIFIER = re.compile(r"[A-Za-z_][A-Za-z0-9_]{0,48}")

# Every statement is built here from an identifier _IDENTIFIER accepted; values are always bound.
_REGISTRY_SQL = {
    "create": "CREATE TABLE IF NOT EXISTS {registry} (model TEXT NOT NULL, kind TEXT NOT NULL,"
              " table_name TEXT NOT NULL, dims INTEGER NOT NULL, revision TEXT, chunk_params TEXT NOT NULL,"
              " PRIMARY KEY (model, kind))",
    "collection": "SELECT dims, revision, chunk_params FROM {registry} WHERE model = ? AND kind = ?",
    "model": "SELECT table_name, dims FROM {registry} WHERE model = ? LIMIT 1",
    "tables": "SELECT DISTINCT model, table_name FROM {registry}",
    "record": "INSERT INTO {registry} (model, kind, table_name, dims, revision, chunk_params) VALUES (?, ?, ?, ?, ?, ?)",
}
_STAMPS_SQL = {
    "create": "CREATE TABLE IF NOT EXISTS {stamps} (model TEXT NOT NULL, partition TEXT NOT NULL,"
              " stamp INTEGER NOT NULL, PRIMARY KEY (model, partition)) WITHOUT ROWID",
    "read": "SELECT stamp FROM {stamps} WHERE model = ? AND partition = ?",
    "write": "INSERT OR REPLACE INTO {stamps} (model, partition, stamp) VALUES (?, ?, ?)",
    "clear": "DELETE FROM {stamps} WHERE model = ? AND partition = ?",
}
_ROWS_SQL = {
    "create": "CREATE TABLE IF NOT EXISTS {table} (partition TEXT NOT NULL, kind TEXT NOT NULL, key TEXT NOT NULL,"
              " n INTEGER NOT NULL, version INTEGER NOT NULL DEFAULT 0, scope TEXT, parent TEXT, created_at TEXT,"
              " meta TEXT, made_from TEXT, vector BLOB NOT NULL, PRIMARY KEY (partition, kind, key, n))",
    "insert": "INSERT OR REPLACE INTO {table} (partition, kind, key, n, version, scope, parent, created_at, meta,"
              " made_from, vector) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    "load": "SELECT kind, key, n, scope, parent, meta, vector FROM {table} WHERE partition = ? ORDER BY key, n, kind",
    "delete_item": "DELETE FROM {table} WHERE partition = ? AND kind = ? AND key = ?",
    "delete_kind": "DELETE FROM {table} WHERE partition = ? AND kind = ?",
    "delete_partition": "DELETE FROM {table} WHERE partition = ?",
    "count": "SELECT COUNT(*) FROM {table} WHERE partition = ?",
    "versions": "SELECT key, MIN(version) FROM {table} WHERE partition = ? AND kind = ?"
                " AND key IN (SELECT value FROM json_each(?)) GROUP BY key",
    "holds": "SELECT COUNT(*), COUNT(CASE WHEN made_from = ? THEN 1 END) FROM {table}"
             " WHERE partition = ? AND kind = ? AND key = ?",
    "keys": "SELECT DISTINCT key, parent FROM {table} WHERE partition = :partition AND kind = :kind"
            " AND (:parent IS NULL OR parent = :parent)",
    "any": "SELECT 1 FROM {table} WHERE partition = ? LIMIT 1",
    "any_of": "SELECT 1 FROM {table} WHERE partition = ? AND kind IN (SELECT value FROM json_each(?)) LIMIT 1",
    "count_kind": "SELECT COUNT(*) FROM {table} WHERE partition = ? AND kind = ?",
}


def _identifier(name: str) -> str:
    if not isinstance(name, str) or not _IDENTIFIER.fullmatch(name):
        raise ValueError("a table name is letters, digits and underscores")
    return name


class SqliteVectors:
    def __init__(self, db: SqliteDatabase, *, collections_table: str = COLLECTIONS_TABLE,
                 stamps_table: str = STAMPS_TABLE, table_prefix: str = TABLE_PREFIX):
        self._db = db
        self._prefix = _identifier(table_prefix)
        registry = _identifier(collections_table)
        self._registry = {name: sql.format(registry=registry) for name, sql in _REGISTRY_SQL.items()}
        stamps = _identifier(stamps_table)
        self._stamps = {name: sql.format(stamps=stamps) for name, sql in _STAMPS_SQL.items()}
        self._statements: dict[str, dict[str, str]] = {}
        self._lock = threading.Lock()
        # (model, partition) -> (the stamp it was read under, the matrix and its rows)
        self._loaded: dict[tuple[str, str], tuple[int, dict]] = {}
        self._epoch = 0

        def create(conn):
            conn.execute(self._registry["create"])
            conn.execute(self._stamps["create"])

        self._db.write(create)

    # --- tables --------------------------------------------------------------
    def table_for(self, model: str) -> str:
        return self._prefix + hashlib.sha256(model.encode("utf-8")).hexdigest()[:16]

    def _sql(self, table: str) -> dict[str, str]:
        statements = self._statements.get(table)
        if statements is None:
            table = _identifier(table)
            statements = self._statements[table] = {name: sql.format(table=table) for name, sql in _ROWS_SQL.items()}
        return statements

    def _model(self, model: str) -> Optional[tuple[str, int]]:
        """(table, dims) of a model that has a collection."""
        row = self._db.conn().execute(self._registry["model"], (model,)).fetchone()
        return None if row is None else (row[0], int(row[1]))

    def _tables(self, model: Optional[str]) -> dict[str, str]:
        rows = self._db.conn().execute(self._registry["tables"]).fetchall()
        return {m: t for m, t in rows if model is None or m == model}

    def _ensure(self, conn, kind: str, spec: ModelSpec) -> tuple[str, Optional[str]]:
        """The model's table, and how this write differs from what the (model, kind) collection recorded."""
        known = conn.execute(self._registry["model"], (spec.id,)).fetchone()
        if known is not None and int(known[1]) != spec.dims:
            raise ValueError(f"{spec.id} is indexed with {known[1]} dimensions, not {spec.dims}")
        table = known[0] if known is not None else self.table_for(spec.id)
        params = spec.chunk_params.as_dict()
        recorded = conn.execute(self._registry["collection"], (spec.id, kind)).fetchone()
        if recorded is None:
            conn.execute(self._sql(table)["create"])
            conn.execute(self._registry["record"],
                         (spec.id, kind, table, spec.dims, spec.revision, json.dumps(params, sort_keys=True)))
            return table, None
        if recorded[1] != spec.revision:
            return table, MISMATCH_REVISION
        if json.loads(recorded[2] or "{}") != params:
            return table, MISMATCH_CHUNK_PARAMS
        return table, None

    # --- the cache -----------------------------------------------------------
    def _stamp(self, conn, model: str, table: str, partition: str) -> None:
        """The last statement of a write to the partition's rows: a new stamp, or none where no row is left."""
        if conn.execute(self._sql(table)["any"], (partition,)).fetchone() is None:
            conn.execute(self._stamps["clear"], (model, partition))
        else:
            conn.execute(self._stamps["write"], (model, partition, secrets.randbits(63)))

    def _forget(self, model: str, partition: str) -> None:
        with self._lock:
            self._loaded.pop((model, partition), None)

    def forget_all(self) -> None:
        """Drops every cached matrix: after a partition's file is attached or removed."""
        with metrics.adapter_call(ADAPTER, "forget_all"), self._lock:
            self._loaded.clear()
            self._epoch += 1

    def _matrix(self, model: str, partition: str) -> Optional[dict]:
        import numpy as np

        key = (model, partition)
        # Read before the rows: a write in between leaves the older stamp with the newer rows, and they are read again.
        row = self._db.conn().execute(self._stamps["read"], key).fetchone()
        stamp = None if row is None else row[0]
        with self._lock:
            hit = self._loaded.get(key)
            epoch = self._epoch
        if hit is not None and hit[0] == stamp:
            return hit[1]
        known = self._model(model)
        if known is None:
            return None
        table, dims = known
        rows = self._db.conn().execute(self._sql(table)["load"], (partition,)).fetchall()
        matrix = np.frombuffer(b"".join(r[6] for r in rows), dtype=np.float16).astype(np.float32).reshape(len(rows), dims)
        norms = np.linalg.norm(matrix, axis=1, keepdims=True)
        norms[norms == 0] = 1.0
        loaded = {"matrix": matrix / norms, "rows": [r[:6] for r in rows]}
        with self._lock:
            if stamp is None:
                self._loaded.pop(key, None)
            elif self._epoch == epoch:
                self._loaded[key] = (stamp, loaded)
        return loaded

    # --- the port ------------------------------------------------------------
    def upsert(self, partition: str, kind: str, spec: ModelSpec, rows: Sequence[VectorRow]) -> int:
        with metrics.adapter_call(ADAPTER, "upsert"):
            import numpy as np

            values = []
            for row in rows:
                vector = np.asarray(row.vector, dtype=np.float32)
                if vector.shape != (spec.dims,):
                    raise ValueError(f"{spec.id} vectors have {spec.dims} dimensions")
                with np.errstate(over="ignore"):
                    vector = vector.astype(np.float16)
                if not np.isfinite(vector).all():
                    raise ValueError(f"a {spec.id} vector holds a value float16 cannot")
                values.append((partition, kind, row.key, int(row.n), int(row.version), row.scope, row.parent,
                               row.created_at, json.dumps(dict(row.meta)) if row.meta else None, row.made_from or None,
                               vector.tobytes()))
            if not values:
                return 0
            keys = list(dict.fromkeys(v[2] for v in values))

            def write(conn):
                table, mismatch = self._ensure(conn, kind, spec)
                statements = self._sql(table)
                for key in keys:
                    conn.execute(statements["delete_item"], (partition, kind, key))
                conn.executemany(statements["insert"], values)
                self._stamp(conn, spec.id, table, partition)
                return mismatch

            mismatch = self._db.write(overwriting(write))
            self._forget(spec.id, partition)
            if mismatch is not None:
                metrics.count(metrics.COLLECTION_PARAM_MISMATCH, adapter=ADAPTER, kind=kind, model=spec.id, code=mismatch)
                logger.warning("collection_param_mismatch adapter=%s kind=%s code=%s", ADAPTER, kind, mismatch)
            return len(values)

    def delete(self, partition: str, kind: Optional[str] = None, *, keys: Optional[Sequence[str]] = None,
               model: Optional[str] = None) -> int:
        with metrics.adapter_call(ADAPTER, "delete"):
            if keys is not None and kind is None:
                raise ValueError("deleting by keys needs the kind")
            tables = self._tables(model)
            if not tables:
                return 0
            wanted = None if keys is None else list(dict.fromkeys(keys))

            def write(conn):
                removed = 0
                for name, table in tables.items():
                    statements, gone = self._sql(table), 0
                    if wanted is not None:
                        for key in wanted:
                            gone += conn.execute(statements["delete_item"], (partition, kind, key)).rowcount
                    elif kind is not None:
                        gone = conn.execute(statements["delete_kind"], (partition, kind)).rowcount
                    else:
                        gone = conn.execute(statements["delete_partition"], (partition,)).rowcount
                    if gone:
                        self._stamp(conn, name, table, partition)
                    removed += gone
                return removed

            removed = self._db.write(overwriting(write))
            for name in tables:
                self._forget(name, partition)
            return removed

    def ready(self, partition: str, spec: ModelSpec) -> None:
        with metrics.adapter_call(ADAPTER, "ready"):
            self._db.conn().execute("SELECT 1").fetchone()

    def delete_outdated(self, partition: str, kind: str, items: Mapping[str, CurrentText], *, besides: ModelSpec,
                        sure: Callable[[], bool]) -> int:
        """By their version: this store keeps no text."""
        with metrics.adapter_call(ADAPTER, "delete_outdated"):
            asked, gone = (partition, kind, json.dumps(list(items))), {}
            for model, table in self._tables(None).items():
                if model != besides.id:
                    rows = self._db.conn().execute(self._sql(table)["versions"], asked).fetchall()
                    if old := [key for key, version in rows if not items[key].has(int(version), None)]:
                        gone[model] = old
            if not gone or not sure():
                return 0
            return sum(self.delete(partition, kind, keys=keys, model=model) for model, keys in gone.items())

    def search(self, partition: str, spec: ModelSpec, vector: Sequence[float], *,
               kinds: Optional[Sequence[str]] = None, scopes: Optional[Sequence[str]] = None,
               parents: Optional[Sequence[str]] = None, top_k: int = 50,
               keys: Optional[Sequence[str]] = None) -> list[VectorHit]:
        with metrics.adapter_call(ADAPTER, "search"):
            import numpy as np

            query = np.asarray(vector, dtype=np.float32)
            if query.shape != (spec.dims,):
                raise ValueError(f"{spec.id} vectors have {spec.dims} dimensions")
            norm = float(np.linalg.norm(query))
            wanted = [None if f is None else set(f) for f in (kinds, keys, scopes, parents)]
            if not np.isfinite(norm) or norm == 0.0 or top_k <= 0 or any(f is not None and not f for f in wanted):
                return []
            query = query / norm
            wanted_kinds, wanted_keys, wanted_scopes, wanted_parents = wanted
            filtered = any(f is not None for f in wanted)
            loaded = self._matrix(spec.id, partition)
            if loaded is None or not loaded["rows"]:
                return []
            rows = loaded["rows"]
            scores = loaded["matrix"] @ query
            # core.index.vectors.nearness, over the whole matrix at once.
            steps = np.rint(scores.astype(np.float64) * COSINE_STEPS)
            if filtered:
                candidates = np.fromiter(
                    (i for i, r in enumerate(rows)
                     if (wanted_kinds is None or r[0] in wanted_kinds)
                     and (wanted_keys is None or r[1] in wanted_keys)
                     and (wanted_scopes is None or r[3] in wanted_scopes)
                     and (wanted_parents is None or r[4] in wanted_parents)), dtype=np.int64)
            else:
                candidates = np.arange(len(rows))
            if len(candidates) > top_k:
                # Everything as near as the top_k-th, so the sort sees few rows and still every tie.
                near = steps[candidates]
                candidates = candidates[near >= np.partition(near, len(near) - top_k)[len(near) - top_k]]
            # Rows are loaded in the order a tie is broken in, and the sort is stable.
            order = candidates[np.argsort(-steps[candidates], kind="stable")][:top_k]
            return [VectorHit(ChunkRef(partition, row[0], row[1], row[2]), float(scores[i]), row[3], row[4],
                              json.loads(row[5]) if row[5] else {})
                    for i in order for row in (rows[i],)]

    def texts(self, partition: str, refs: Sequence[ChunkRef], spec: ModelSpec) -> dict[ChunkRef, str]:
        """None: the text index beside this store holds every chunk's text."""
        with metrics.adapter_call(ADAPTER, "texts"):
            return {}

    def count(self, partition: str, spec: ModelSpec, kind: Optional[str] = None) -> int:
        with metrics.adapter_call(ADAPTER, "count"):
            known = self._model(spec.id)
            if known is None:
                return 0
            statements = self._sql(known[0])
            if kind is None:
                return self._db.conn().execute(statements["count"], (partition,)).fetchone()[0]
            return self._db.conn().execute(statements["count_kind"], (partition, kind)).fetchone()[0]

    def versions(self, partition: str, spec: ModelSpec, kind: str, keys: Sequence[str]) -> dict[str, Optional[int]]:
        with metrics.adapter_call(ADAPTER, "versions"):
            known = self._model(spec.id)
            if known is None or not keys:
                return {}
            rows = self._db.conn().execute(self._sql(known[0])["versions"], (partition, kind, json.dumps(list(keys))))
            return {key: int(version) for key, version in rows.fetchall()}

    def holds(self, partition: str, spec: ModelSpec, kind: str, key: str, made_from: str, chunks: int) -> bool:
        with metrics.adapter_call(ADAPTER, "holds"):
            known = self._model(spec.id)
            if known is None or chunks < 1:
                return False
            row = self._db.conn().execute(self._sql(known[0])["holds"], (made_from, partition, kind, key)).fetchone()
            return tuple(row) == (chunks, chunks)

    def keys(self, partition: str, kind: str, *, parent: Optional[str] = None) -> dict[str, Optional[str]]:
        with metrics.adapter_call(ADAPTER, "keys"):
            asked, found = {"partition": partition, "kind": kind, "parent": parent}, {}
            for table in set(self._tables(None).values()):
                found.update(self._db.conn().execute(self._sql(table)["keys"], asked).fetchall())
            return found

    def models(self, partition: str, *, kinds: Optional[Sequence[str]] = None, besides: Sequence[ModelSpec] = ()) -> list[str]:
        with metrics.adapter_call(ADAPTER, "models"):
            name, asked = ("any", (partition,)) if kinds is None else ("any_of", (partition, json.dumps(list(kinds))))
            left_out = {spec.id for spec in besides}
            return sorted(model for model, table in self._tables(None).items() if model not in left_out
                          and self._db.conn().execute(self._sql(table)[name], asked).fetchone() is not None)

    def describe(self, kind: str, spec: ModelSpec, *, partition: Optional[str] = None) -> Optional[CollectionInfo]:
        with metrics.adapter_call(ADAPTER, "describe"):
            row = self._db.conn().execute(self._registry["collection"], (spec.id, kind)).fetchone()
            if row is None:
                return None
            return CollectionInfo(kind, spec.id, int(row[0]), row[1], json.loads(row[2] or "{}"))
