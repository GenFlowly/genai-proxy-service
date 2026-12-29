"""SqliteVectors beyond the port's conformance: its cache, its tables and its refusals."""
import importlib.util
import json
import os
import shutil
import sqlite3
import subprocess
import sys
import tempfile
import threading
import unittest
from dataclasses import replace

from encoding_library.adapters.sqlite_db import Database
from encoding_library.adapters.sqlite_vectors import (
    COLLECTIONS_TABLE, STAMPS_TABLE, TABLE_PREFIX, SqliteVectors,
)
from encoding_library.core import metrics
from encoding_library.core.registry import ModelSpec
from encoding_library.core.types import VectorRow

HAS_NUMPY = importlib.util.find_spec("numpy") is not None
P1, P2 = "partition-1", "partition-2"


def _spec(name: str = "model-a", **changes) -> ModelSpec:
    return replace(ModelSpec(id=name, vendor="onnx", name=name, dims=4, max_tokens=512, revision="r1"), **changes)


class HostDatabase:
    """A host's own handle: the two methods the adapter may use, and nothing else."""

    def __init__(self, inner: Database):
        self._inner = inner

    def conn(self):
        return self._inner.conn()

    def write(self, fn):
        return self._inner.write(fn)


@unittest.skipUnless(HAS_NUMPY, "numpy is not installed")
class SqliteVectorsTest(unittest.TestCase):
    def setUp(self):
        self.sink = metrics.MemorySink()
        metrics.set_sink(self.sink, strict=True)
        self.addCleanup(metrics.set_sink, metrics.NullSink())
        self.folder = tempfile.mkdtemp(prefix="rag-sqlite-vectors-")
        self.addCleanup(shutil.rmtree, self.folder, ignore_errors=True)
        self.path = os.path.join(self.folder, "rag.db")
        self.db = Database(self.path)
        self.addCleanup(self.db.close)
        self.index = SqliteVectors(HostDatabase(self.db))
        self.spec = _spec()

    def _keys(self, partition=P1, index=None, vector=(1, 0, 0, 0), **filters):
        return [h.ref.key for h in (index or self.index).search([partition], self.spec, vector, **filters)]

    # --- the cache ---------------------------------------------------------------
    def test_a_write_or_delete_after_a_search_is_seen_by_the_next_one(self):
        self.index.upsert(P1, "memory", self.spec, [VectorRow("a", 0, [1, 0, 0, 0])])
        self.assertEqual(self._keys(), ["a"])
        self.index.upsert(P1, "memory", self.spec, [VectorRow("b", 0, [0.9, 0.1, 0, 0])])
        self.assertEqual(self._keys(), ["a", "b"])
        self.index.delete(P1, "memory", keys=["a"])
        self.assertEqual(self._keys(), ["b"])
        self.index.delete(P1)
        self.assertEqual(self._keys(), [])

    def test_a_write_drops_only_its_own_partitions_matrix(self):
        for partition in (P1, P2):
            self.index.upsert(partition, "memory", self.spec, [VectorRow("a", 0, [1, 0, 0, 0])])
            self._keys(partition)
        kept = self.index._loaded[(self.spec.id, P2)]
        self.index.upsert(P1, "memory", self.spec, [VectorRow("b", 0, [1, 0, 0, 0])])
        self.assertNotIn((self.spec.id, P1), self.index._loaded)
        self.assertIs(self.index._loaded[(self.spec.id, P2)], kept)

    def test_forget_all_shows_rows_written_behind_the_adapter(self):
        self.index.upsert(P1, "memory", self.spec, [VectorRow("a", 0, [1, 0, 0, 0])])
        self.index.upsert(P1, "memory", self.spec, [VectorRow("b", 0, [0.9, 0.1, 0, 0])])
        self.assertEqual(self._keys(), ["a", "b"])
        self.db.write(lambda conn: conn.execute(f"DELETE FROM {self.index.table_for(self.spec.id)} WHERE key = 'a'"))
        self.assertEqual(self._keys(), ["a", "b"])
        self.index.forget_all()
        self.assertEqual(self._keys(), ["b"])

    def test_what_another_instance_writes_or_deletes_is_seen_at_once(self):
        elsewhere = Database(self.path)
        self.addCleanup(elsewhere.close)
        for name, other in (("the same handle", SqliteVectors(self.db)), ("another handle", SqliteVectors(elsewhere))):
            with self.subTest(name):
                self.index.upsert(P1, "memory", self.spec, [VectorRow("a", 0, [1, 0, 0, 0])])
                self.assertEqual((self._keys(), self._keys(index=other)), (["a"], ["a"]))
                other.upsert(P1, "memory", self.spec, [VectorRow("b", 0, [0.9, 0.1, 0, 0])])
                self.assertEqual(self._keys(), ["a", "b"])
                other.delete(P1, "memory", keys=["a"])
                self.assertEqual((self._keys(), self._keys(index=other)), (["b"], ["b"]))
                self.index.delete(P1)
                self.assertEqual((self._keys(), self._keys(index=other)), ([], []))

    def test_what_another_process_deletes_is_not_found(self):
        self.index.upsert(P1, "memory", self.spec, [VectorRow("a", 0, [1, 0, 0, 0]), VectorRow("b", 0, [0.9, 0.1, 0, 0])])
        self.assertEqual(self._keys(), ["a", "b"])
        program = ("import sys\n"
                   "from encoding_library.adapters.sqlite_db import Database\n"
                   "from encoding_library.adapters.sqlite_vectors import SqliteVectors\n"
                   "print(SqliteVectors(Database(sys.argv[1])).delete(sys.argv[2], 'memory', keys=['a']))\n")
        done = subprocess.run([sys.executable, "-c", program, self.path, P1], capture_output=True, text=True, timeout=60)
        # gRPC, open in this process beside other tests, writes to a child's stderr: it is no sign of a failure.
        self.assertEqual((done.returncode, done.stdout.strip()), (0, "1"), done.stderr)
        self.assertEqual(self._keys(), ["b"])

    def test_a_partition_emptied_and_filled_again_elsewhere_is_read_again(self):
        other = SqliteVectors(self.db)
        for key in ("a", "b", "c"):
            other.upsert(P1, "memory", self.spec, [VectorRow(key, 0, [1, 0, 0, 0])])
            self.assertEqual(self._keys(), [key])
            other.delete(P1)

    def test_a_stamp_is_kept_only_where_there_are_rows(self):
        def stamps():
            rows = self.db.conn().execute(f"SELECT model, partition, stamp FROM {STAMPS_TABLE} ORDER BY partition")
            return {(model, partition): stamp for model, partition, stamp in rows}

        for partition in (P1, P2):
            self.index.upsert(partition, "memory", self.spec, [VectorRow(key, 0, [1, 0, 0, 0]) for key in ("a", "b")])
        first = stamps()
        self.assertEqual(set(first), {("model-a", P1), ("model-a", P2)})
        self.index.delete(P1, "memory", keys=["nothing"])
        self.assertEqual(stamps(), first)
        self.index.delete(P1, "memory", keys=["a"])
        self.assertNotEqual(stamps()[("model-a", P1)], first[("model-a", P1)])
        self.assertEqual(stamps()[("model-a", P2)], first[("model-a", P2)])
        self.index.delete(P1, "memory", keys=["b"])
        self.index.delete(P2)
        self.assertEqual(stamps(), {})

    def test_rows_without_a_stamp_are_never_cached(self):
        self.index.upsert(P1, "memory", self.spec, [VectorRow("a", 0, [1, 0, 0, 0])])
        self.db.write(lambda conn: conn.execute(f"DELETE FROM {STAMPS_TABLE}"))
        self.assertEqual(self._keys(), ["a"])
        self.assertEqual(self.index._loaded, {})
        self.db.write(lambda conn: conn.execute(f"DELETE FROM {self.index.table_for(self.spec.id)}"))
        self.assertEqual(self._keys(), [])

    def test_a_deleted_or_replaced_row_is_overwritten(self):
        """Whoever opened the handle. The row alone fills many pages, which are free afterwards."""
        class Keeps(Database):
            def _connect(self):
                conn = super()._connect()
                conn.execute("PRAGMA secure_delete = OFF")
                return conn

        row = VectorRow("a", 0, [1, 0, 0, 0], meta={"title": "Diagnosis " * 10_000})
        for name, act in (("delete", lambda index: index.delete(P1, "memory", keys=["a"])),
                          ("partition", lambda index: index.delete(P1)),
                          ("replace", lambda index: index.upsert(P1, "memory", self.spec, [replace(row, meta={})]))):
            with self.subTest(name):
                writer, handle = (Keeps(os.path.join(self.folder, f"{name}.db")) for _ in range(2))
                self.addCleanup(handle.close)
                SqliteVectors(HostDatabase(writer)).upsert(P1, "memory", self.spec, [row])
                writer.close()
                act(SqliteVectors(HostDatabase(handle)))
                handle.conn().execute("PRAGMA wal_checkpoint(TRUNCATE)")
                with open(handle.path, "rb") as file:
                    self.assertLess(file.read().count(b"Diagnosis"), 500)

    def test_a_matrix_read_before_a_write_is_not_cached_after_it(self):
        self.index.upsert(P1, "memory", self.spec, [VectorRow("a", 0, [1, 0, 0, 0])])
        reader = self.db.conn()
        writer = threading.Thread(target=self.index.upsert,
                                  args=(P1, "memory", self.spec, [VectorRow("b", 0, [0.9, 0.1, 0, 0])]))

        class WriteAfterRead:
            def execute(self, sql, *args):
                cursor = reader.execute(sql, *args)
                if "vector FROM" not in sql:
                    return cursor
                rows = cursor.fetchall()
                writer.start()
                writer.join()
                return type("Rows", (), {"fetchall": lambda _: rows})()

        real = self.index._db
        self.index._db = type("Slow", (), {"conn": lambda _: WriteAfterRead(), "write": lambda _, fn: real.write(fn)})()
        self.assertEqual(self._keys(), ["a"])
        self.index._db = real
        self.assertEqual(self._keys(), ["a", "b"])

    def test_threads_write_and_search_at_once(self):
        errors = []

        def work(n):
            try:
                for i in range(10):
                    self.index.upsert(P1, "memory", self.spec, [VectorRow(f"{n}-{i}", 0, [1, n, i, 0])])
                    self.index.search([P1], self.spec, [1, 0, 0, 0])
            except Exception as e:
                errors.append(e)

        threads = [threading.Thread(target=work, args=(n,)) for n in range(6)]
        for t in threads:
            t.start()
        for t in threads:
            t.join()
        self.assertEqual(errors, [])
        self.assertEqual(len(self._keys(top_k=100)), 60)

    # --- tables --------------------------------------------------------------------
    def test_a_model_has_one_table_and_every_name_has_the_librarys_prefix(self):
        self.index.upsert(P1, "memory", self.spec, [VectorRow("a", 0, [1, 0, 0, 0])])
        self.index.upsert(P1, "memory", self.spec, [VectorRow("a", 0, [1, 0, 0, 0])])
        self.index.upsert(P1, "memory", _spec("vendor/model-b"), [VectorRow("a", 0, [1, 0, 0, 0])])
        names = {r[0] for r in self.db.conn().execute("SELECT name FROM sqlite_master WHERE type = 'table'")}
        models = {self.index.table_for("model-a"), self.index.table_for("vendor/model-b")}
        self.assertEqual(names, {COLLECTIONS_TABLE, STAMPS_TABLE} | models)
        self.assertTrue(all(name.startswith("rag_") for name in names))
        self.assertTrue(self.index.table_for("model-a").startswith(TABLE_PREFIX))

    def test_the_registry_records_the_first_write(self):
        self.index.upsert(P1, "memory", self.spec, [VectorRow("a", 0, [1, 0, 0, 0])])
        self.index.upsert(P1, "memory", replace(self.spec, revision="r2"), [VectorRow("b", 0, [1, 0, 0, 0])])
        rows = self.db.conn().execute(f"SELECT model, kind, dims, revision, chunk_params FROM {COLLECTIONS_TABLE}").fetchall()
        self.assertEqual([r[:4] for r in rows], [("model-a", "memory", 4, "r1")])
        self.assertEqual(json.loads(rows[0][4]), self.spec.chunk_params.as_dict())

    def test_a_reopened_file_answers_as_before(self):
        row = VectorRow("a", 2, [1, 0, 0, 0], scope="s", parent="p", meta={"é": [1, "x"]})
        self.index.upsert(P1, "memory", self.spec, [row])
        self.db.close()
        again = SqliteVectors(self.db)
        (hit,) = again.search([P1], self.spec, [1, 0, 0, 0])
        self.assertEqual((hit.ref.key, hit.ref.n, hit.scope, hit.parent, hit.meta), ("a", 2, "s", "p", {"é": [1, "x"]}))
        self.assertEqual(again.describe("memory", self.spec).revision, "r1")

    def test_a_table_name_from_outside_is_an_identifier_or_refused(self):
        for bad in ("rag; DROP TABLE x", "rag vectors", "1rag", "", 'rag"', "r" * 60):
            with self.assertRaises(ValueError):
                SqliteVectors(self.db, table_prefix=bad)
            with self.assertRaises(ValueError):
                SqliteVectors(self.db, collections_table=bad)

    # --- writes ----------------------------------------------------------------------
    def test_a_model_keeps_one_dimension_across_kinds(self):
        self.index.upsert(P1, "memory", self.spec, [VectorRow("a", 0, [1, 0, 0, 0])])
        wider = replace(self.spec, dims=5)
        for kind in ("memory", "instruction"):
            with self.assertRaises(ValueError):
                self.index.upsert(P1, kind, wider, [VectorRow("a", 0, [1, 0, 0, 0, 0])])
        self.assertEqual(self.index.count(P1, self.spec), 1)

    def test_a_write_that_fails_halfway_leaves_the_items_as_they_were(self):
        self.index.upsert(P1, "memory", self.spec, [VectorRow("a", n, [1, n, 0, 0]) for n in range(3)])
        table = self.index.table_for(self.spec.id)
        self.db.write(lambda conn: conn.execute(
            f"CREATE TRIGGER refuse BEFORE INSERT ON {table} WHEN NEW.n = 1 BEGIN SELECT RAISE(ABORT, 'refused'); END"))
        with self.assertRaises(sqlite3.Error):
            self.index.upsert(P1, "memory", self.spec, [VectorRow("a", n, [0, 1, 0, 0]) for n in range(2)])
        self.assertEqual(self.index.count(P1, self.spec), 3)
        self.assertAlmostEqual(self.index.search([P1], self.spec, [1, 0, 0, 0])[0].cosine, 1.0, places=3)

    def test_a_value_float16_cannot_hold_is_refused(self):
        for bad in (1e6, float("nan"), float("inf")):
            with self.assertRaises(ValueError):
                self.index.upsert(P1, "memory", self.spec, [VectorRow("a", 0, [bad, 0, 0, 0])])
        self.assertEqual(self.index.count(P1, self.spec), 0)

    def test_equal_cosines_answer_in_key_then_chunk_order(self):
        rows = [VectorRow(key, n, [1, 0, 0, 0]) for key in ("b", "a", "c") for n in (1, 0)]
        self.index.upsert(P1, "memory", self.spec, rows)
        found = [(h.ref.key, h.ref.n) for h in self.index.search([P1], self.spec, [1, 0, 0, 0], top_k=4)]
        self.assertEqual(found, [("a", 0), ("a", 1), ("b", 0), ("b", 1)])

    def test_a_mismatch_is_logged_by_code_without_the_partition_or_the_key(self):
        self.index.upsert(P1, "memory", self.spec, [VectorRow("secret-key", 0, [1, 0, 0, 0], text="secret text")])
        with self.assertLogs("encoding_library.adapters.sqlite_vectors", level="WARNING") as logs:
            self.index.upsert(P1, "memory", replace(self.spec, revision="r2"),
                              [VectorRow("secret-key", 0, [1, 0, 0, 0], text="secret text")])
        self.assertEqual(len(logs.output), 1)
        self.assertIn("collection_param_mismatch adapter=sqlite_vectors kind=memory code=revision", logs.output[0])
        self.assertNotIn("secret", logs.output[0])
        self.assertNotIn(P1, logs.output[0])

    def test_forget_all_counts_its_call(self):
        self.index.forget_all()
        self.assertEqual(self.sink.total(metrics.ADAPTER_CALLS, adapter="sqlite_vectors", operation="forget_all"), 1)


if __name__ == "__main__":
    unittest.main()
