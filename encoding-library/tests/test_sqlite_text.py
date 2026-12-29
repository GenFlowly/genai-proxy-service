"""SqliteText beyond the port: its schema, the host's handle, its two indexes in step."""
import glob
import os
import random
import sqlite3
import tempfile
import threading
import unittest
from unittest import mock

from conformance import corpus
from conformance.text_index import TRICKY
from encoding_library.adapters import sqlite_text, text_common
from encoding_library.adapters.sqlite_db import Database
from encoding_library.adapters.sqlite_text import SqliteText
from encoding_library.adapters.text_common import TextIndexError
from encoding_library.core import metrics
from encoding_library.core.search import terms as search_terms
from encoding_library.core.types import Chunk, ChunkRef, Doc


class HostDatabase(Database):
    """A handle as the Mac sidecar opens it: rows are sqlite3.Row and foreign keys are on."""

    def _connect(self):
        conn = super()._connect()
        conn.row_factory = sqlite3.Row
        conn.execute("PRAGMA foreign_keys = ON")
        return conn


# (seed, MERGE_PAGES). In 1 and 3 a merge leaves the marks unless a row was added before it, in 25 one merge is not enough
# and a small index is not merged at all, and in 22 and 33 only a VACUUM takes everything out of the file.
ERASED_HISTORIES = ((0, 3), (0, 1000), (1, 3), (1, 1000), (2, 5), (3, 7), (22, 3), (22, 20), (25, 3), (25, 7), (33, 3))


class KeepsDeleted(Database):
    """A host's handle that leaves what it deletes in the file, as SQLite does unless it is told otherwise."""

    def _connect(self):
        conn = super()._connect()
        conn.execute("PRAGMA secure_delete = OFF")
        return conn


def put(index, key, *texts, partition="p", version=1, **fields):
    index.put(Doc(partition, "memory", key, "", version=version, **fields), [Chunk(n, t) for n, t in enumerate(texts)])


def keys(hits):
    return [hit.chunk.ref.key for hit in hits]


class SqliteTextTest(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.path = os.path.join(folder.name, "index.sqlite")
        self.db = HostDatabase(self.path)
        self.addCleanup(self.db.close)
        self.sink = metrics.MemorySink()
        metrics.set_sink(self.sink, strict=True)
        self.addCleanup(metrics.set_sink, metrics.NullSink())

    def _check(self, table="rag_chunks"):
        """FTS5's own check that an index holds exactly what its content table does."""
        for index in ("words", "idents"):
            self.db.write(lambda conn, name=f"{table}_{index}": conn.execute(
                f"INSERT INTO {name} ({name}, rank) VALUES ('integrity-check', 1)"))

    def _plans(self, call) -> list:
        """(statement, its query plan) of every SELECT the call runs."""
        read: list[str] = []
        self.db.conn().set_trace_callback(read.append)
        call()
        self.db.conn().set_trace_callback(None)
        return [(statement, " ".join(row[3] for row in self.db.conn().execute("EXPLAIN QUERY PLAN " + statement)))
                for statement in read if statement.startswith("SELECT")]

    def test_the_schema_is_made_once_and_kept(self):
        put(SqliteText(self.db), "a", "kettle parse_config")
        again = SqliteText(self.db)
        again.ensure_schema()
        self.assertEqual(keys(again.search(["p"], ["kettle"])), ["a"])
        versions = [tuple(row) for row in self.db.conn().execute("SELECT name, version FROM rag_schema")]
        self.assertEqual(versions, [("rag_chunks", 1)])

    def test_another_handle_reads_what_was_written(self):
        put(SqliteText(self.db), "a", "kettle")
        other = Database(self.path)
        self.addCleanup(other.close)
        self.assertEqual(keys(SqliteText(other).search(["p"], ["kettle"])), ["a"])

    def test_a_newer_schema_is_refused(self):
        SqliteText(self.db)
        self.db.write(lambda conn: conn.execute("UPDATE rag_schema SET version = 99"))
        with self.assertRaises(TextIndexError) as raised:
            SqliteText(self.db)
        self.assertEqual(raised.exception.code, "text_schema_too_new")

    def test_only_prefixed_tables_are_made_beside_the_host_s(self):
        self.db.write(lambda conn: conn.execute("CREATE TABLE search_docs (id TEXT)"))
        SqliteText(self.db)
        names = {row[0] for row in self.db.conn().execute("SELECT name FROM sqlite_master WHERE type = 'table'")}
        self.assertEqual({name for name in names if not name.startswith("rag_")}, {"search_docs"})

    def test_two_indexes_in_one_file_do_not_meet(self):
        first, second = SqliteText(self.db), SqliteText(self.db, table="rag_other")
        put(first, "a", "kettle")
        self.assertEqual((second.count("p"), second.search(["p"], ["kettle"])), (0, []))

    def test_the_word_index_holds_the_shared_tokenizer_s_tokens(self):
        index = SqliteText(self.db)
        for n, text in enumerate(TRICKY):
            put(index, f"k{n}", text)
        conn = self.db.conn()
        conn.execute("CREATE VIRTUAL TABLE temp.held USING fts5vocab(main, rag_chunks_words, instance)")
        for n, text in enumerate(TRICKY):
            row = conn.execute('SELECT id FROM rag_chunks WHERE "key" = ?', (f"k{n}",)).fetchone()
            held = [r[0] for r in conn.execute("SELECT term FROM temp.held WHERE doc = ? ORDER BY offset", (row[0],))]
            self.assertEqual(held, search_terms.tokens(text), text)

    def test_the_indexes_stay_in_step_through_puts_and_removes(self):
        index = SqliteText(self.db)
        for n in range(30):
            put(index, f"k{n % 7}", f"kettle {n} parse_config{n}", "the stove", *(["more"] * (n % 3)), version=n)
            if n % 5 == 0:
                index.remove("p", "memory", f"k{(n + 3) % 7}")
        self._check()
        self.assertEqual(keys(index.search(["p"], [], identifier_words=["config29"])), ["k1"])
        self.assertEqual(index.search(["p"], [], identifier_words=["config22"]), [])
        index.remove_partition("p")
        self._check()
        self.assertEqual(index.search(["p"], ["kettle"], identifier_words=["parse_config"]), [])

    def test_a_failed_put_leaves_the_item_as_it_was(self):
        index = SqliteText(self.db)
        put(index, "a", "kettle")
        with self.assertRaises(ValueError):
            put(index, "a", "garden", version=2, meta={"bad": float("nan")})
        with self.assertRaises(ValueError):
            index.put(Doc("p", "memory", "a", "", version=2), [Chunk(0, "garden"), Chunk(0, "stove")])
        self.assertEqual((keys(index.search(["p"], ["kettle"])), index.version("p", "memory", "a")), (["a"], 1))
        self._check()

    def test_a_partition_is_removed_in_batches(self):
        for removed in (6, 7):
            index = SqliteText(self.db, delete_batch=3)
            for n in range(removed):
                put(index, f"k{n}", "kettle parse_config")
                put(index, f"k{n}", "kettle", partition="other")
            self.assertEqual(index.remove_partition("p"), removed)
            self.assertEqual((index.count("p"), index.count("other")), (0, removed))
            self._check()

    # --- what is deleted leaves the file -------------------------------------------
    # A text that is deleted or replaced later is written in these letters only. Three bytes each, one case.
    DOOMED = [chr(code) for code in range(0x1200, 0x1230)]

    def _doomed(self, rng) -> str:
        def word(size):
            return "".join(rng.choices(self.DOOMED, k=size))

        return " ".join([word(rng.randint(1, 9)) for _ in range(rng.randint(1, 40))] + [f"{word(3)}_{word(4)}"])

    def _handle(self, name="kept.sqlite") -> Database:
        db = KeepsDeleted(os.path.join(os.path.dirname(self.path), name))
        self.addCleanup(db.close)
        return db

    def _indexed(self, db) -> int:
        """How often a doomed letter is in what the two word indexes store."""
        stored = [row[0] for index in ("words", "idents") for column, table in (("block", "data"), ("term", "idx"))
                  for row in db.conn().execute(f"SELECT CAST({column} AS BLOB) FROM rag_chunks_{index}_{table}")]
        return sum(b"".join(stored).count(letter.encode()) for letter in self.DOOMED)

    def _in_files(self, db) -> int:
        """How often one is in the file or beside it."""
        raw = b""
        for path in glob.glob(db.path + "*"):
            with open(path, "rb") as file:
                raw += file.read()
        return sum(raw.count(letter.encode()) for letter in self.DOOMED)

    def _sound(self, db) -> None:
        for name in ("words", "idents"):
            db.write(lambda conn: conn.execute(
                f"INSERT INTO rag_chunks_{name} (rag_chunks_{name}, rank) VALUES ('integrity-check', 1)"))

    def test_the_text_of_a_deleted_or_replaced_chunk_is_overwritten(self):
        """Whoever opened the handle. The chunk alone fills many pages, which are free afterwards."""
        for act in (lambda index: index.remove("p", "memory", "a"), lambda index: index.remove_partition("p"),
                    lambda index: put(index, "a", "kettle", version=2)):
            rng, db = random.Random(1), self._handle(f"{id(act)}.sqlite")
            index = SqliteText(db)
            text = " ".join(self._doomed(rng) for _ in range(400))
            put(index, "a", text)
            self.assertGreater(self._in_files(db), len(text) // 2)
            db.close()
            db = self._handle(f"{id(act)}.sqlite")
            index = SqliteText(db)
            act(index)
            self.assertTrue(index.erase_deleted())
            self.assertLess(self._in_files(db), len(text) // 20)

    def test_a_handle_of_the_library_overwrites_what_any_adapter_deletes(self):
        self.assertEqual(Database(":memory:").conn().execute("PRAGMA secure_delete").fetchone(), (1,))

    def test_a_removed_partition_leaves_no_word_in_the_indexes(self):
        rng, db = random.Random(1), self._handle()
        index = SqliteText(db, delete_batch=20)
        for n in range(120):
            put(index, f"k{n}", self._doomed(rng), self._doomed(rng), meta={"title": self._doomed(rng)})
            put(index, f"k{n}", f"blood pressure plan {n} parse_config{n}", partition="other")
        self.assertGreater(self._indexed(db), 1000)
        self.assertEqual(index.remove_partition("p"), 240)
        self.assertEqual(self._indexed(db), 0)
        self.assertEqual(len(index.search(["other"], ["pressure"], limit=200)), 120)
        self.assertEqual(keys(index.search(["other"], [], identifier_words=["config77"])), ["k77"])

    def _history(self, index, rng) -> None:
        """Texts that come and go beside another partition's; the last of them are gone or replaced."""
        for version in range(rng.randint(1, 150)):
            key = f"k{rng.randrange(40)}"
            if rng.random() < 0.25:
                index.remove("p", "memory", key)
            else:
                put(index, key, *(self._doomed(rng) for _ in range(rng.randint(1, 4))), version=version)
        for n in range(rng.randint(0, 80)):
            words = " ".join(rng.choices(["blood", "pressure", "plan", "kettle", "stove"], k=200))
            put(index, f"live{n}", f"{words} parse_config{n}", partition="q", version=rng.randrange(9))
        if rng.random() < 0.5:
            index.remove_partition("p")
        for n in range(40):
            if n % 2:
                index.remove("p", "memory", f"k{n}")
            else:
                put(index, f"k{n}", f"blood pressure plan parse_config{n}", version=1000)

    def test_nothing_that_was_removed_or_replaced_is_left_when_it_is_erased(self):
        # An index of more pages than MERGE_PAGES is merged, a smaller one rebuilt.
        for seed, pages in ERASED_HISTORIES:
            with self.subTest(seed=seed, pages=pages), mock.patch.object(sqlite_text, "MERGE_PAGES", pages):
                db = self._handle(f"{seed}-{pages}.sqlite")
                index = SqliteText(db)
                self._history(index, random.Random(seed))
                self.assertGreater(self._in_files(db), 0)
                self.assertTrue(index.erase_deleted())
                self.assertEqual(self._indexed(db), 0)
                self.assertTrue(index.erase_deleted(vacuum=True))
                self.assertEqual(self._in_files(db), 0)
                self.assertEqual(len(index.search(["p"], ["pressure"])), 20)
                self._sound(db)

    def test_erasing_waits_for_a_reader_and_says_so(self):
        db = Database(os.path.join(os.path.dirname(self.path), "read.sqlite"), busy_timeout_ms=50)
        self.addCleanup(db.close)
        index = SqliteText(db)
        put(index, "a", "kettle")
        reader = sqlite3.connect(db.path, isolation_level=None)
        self.addCleanup(reader.close)
        reader.execute("BEGIN")
        reader.execute("SELECT count(*) FROM rag_chunks").fetchone()
        index.remove("p", "memory", "a")
        self.assertFalse(index.erase_deleted())
        reader.execute("COMMIT")
        self.assertTrue(index.erase_deleted())
        self.assertEqual(os.path.getsize(db.path + "-wal"), 0)

    def test_erasing_lets_other_writers_in_between_and_does_nothing_twice(self):
        index = SqliteText(self.db)
        rng = random.Random(2)
        words = [f"w{n}" for n in range(3000)]
        for n in range(200):
            put(index, f"k{n}", " ".join(rng.choices(words, k=300)))
        for n in range(100):
            index.remove("p", "memory", f"k{n}")
        writes = []
        real = self.db.write
        self.db.write = lambda fn: writes.append(1) or real(fn)
        with mock.patch.object(sqlite_text, "MERGE_PAGES", 10):
            index.erase_deleted()
        self.assertGreater(len(writes), 15)
        put(index, "new", "kettle")
        writes.clear()
        index.erase_deleted()
        self.assertEqual(len(writes), 1, "nothing was deleted since: one look")
        self._check()

    def test_erasing_again_and_again(self):
        rng, db = random.Random(7), self._handle()
        index = SqliteText(db)
        with mock.patch.object(sqlite_text, "MERGE_PAGES", 3):
            for n in range(60):
                put(index, f"kept{n}", f"garden {n} " + " ".join(f"w{rng.randrange(9999)}" for _ in range(300)))
            for version in range(80):
                put(index, "a", self._doomed(rng), version=2 * version)
                put(index, "a", f"kettle {version} parse_config{version}", version=2 * version + 1)
                index.erase_deleted()
                self.assertEqual(self._indexed(db), 0, version)
        self.assertEqual(keys(index.search(["p"], ["kettle", "79"], identifier_words=["config79"])), ["a"])
        self.assertEqual(index.search(["p"], [], identifier_words=["config78"]), [])
        self._sound(db)

    def test_erasing_that_was_cut_short_starts_again(self):
        for step in (2, 3, 4, 5):
            with self.subTest(step=step):
                rng, db = random.Random(3), self._handle(f"{step}.sqlite")
                index = SqliteText(db)
                for n in range(60):
                    put(index, f"k{n}", self._doomed(rng), self._doomed(rng))
                for n in range(60):
                    put(index, f"k{n}", f"kettle {n}", version=2)
                real, calls = db.write, []

                def dies(fn):
                    calls.append(1)
                    if len(calls) == step:
                        raise KeyboardInterrupt()
                    return real(fn)

                db.write = dies
                with mock.patch.object(sqlite_text, "MERGE_PAGES", 3), self.assertRaises(KeyboardInterrupt):
                    index.erase_deleted()
                db.write = real
                self.assertGreater(self._indexed(db), 0)
                self.assertTrue(index.erase_deleted())
                self.assertEqual(self._indexed(db), 0)

    def test_a_run_that_ends_does_not_hide_another_that_was_cut_short(self):
        rng, db = random.Random(5), self._handle()
        index = SqliteText(db)
        for n in range(60):
            put(index, f"k{n}", self._doomed(rng), self._doomed(rng))
        index.remove("p", "memory", "k0")
        real, calls = db.write, []

        def second_dies(fn):
            calls.append(1)
            call = len(calls)
            if call == 4:  # the first run's last write, which takes its number away
                for n in range(1, 60):
                    real(lambda conn: conn.execute('DELETE FROM rag_chunks WHERE "key" = ?', (f"k{n}",)))
                with self.assertRaises(KeyboardInterrupt):
                    index.erase_deleted()
            if call == 6:
                raise KeyboardInterrupt()
            return real(fn)

        db.write = second_dies
        with mock.patch.object(sqlite_text, "MERGE_PAGES", 1000):
            index.erase_deleted()
        db.write = real
        self.assertEqual(len(calls), 6)
        self.assertGreater(self._indexed(db), 0)
        self.assertTrue(index.erase_deleted())
        self.assertEqual(self._indexed(db), 0)
        self.assertEqual(db.conn().execute("SELECT count(*) FROM rag_chunks_erase").fetchone(), (0,))

    def test_what_is_deleted_while_others_are_erased_is_erased_next(self):
        rng, db = random.Random(4), self._handle()
        index = SqliteText(db)
        for n in range(60):
            put(index, f"k{n}", self._doomed(rng), self._doomed(rng))
        for n in range(30):
            index.remove("p", "memory", f"k{n}")
        real, more = db.write, iter(range(30, 60))

        def meanwhile(fn):
            out = real(fn)
            n = next(more, None)
            if n is not None:
                real(lambda conn: conn.execute('DELETE FROM rag_chunks WHERE "key" = ?', (f"k{n}",)))
            return out

        db.write = meanwhile
        index.erase_deleted()
        db.write = real
        for n in more:
            index.remove("p", "memory", f"k{n}")
        self.assertEqual(index.count("p"), 0)
        self.assertTrue(index.erase_deleted())
        self.assertEqual(self._indexed(db), 0)

    def test_another_partition_does_not_move_a_ranking(self):
        index = SqliteText(self.db)
        put(index, "a", "kettle kettle word word word", partition="mine")
        put(index, "b", "stove word", partition="mine")
        put(index, "c", "garden", partition="mine")

        def ranked():
            return [(hit.chunk.ref, hit.rank) for hit in index.search(["mine"], ["kettle", "stove"], match_all=False)]

        before = ranked()
        for n in range(20):
            put(index, f"o{n}", "stove " * 30, partition="other")
        self.assertEqual(len(before), 2)
        self.assertEqual(ranked(), before)

    def test_the_score_is_fts5_s_own_where_a_search_names_every_partition(self):
        index = SqliteText(self.db)
        corpus.load(index)
        compared = 0
        for query in corpus.queries():
            terms = search_terms.query_terms(query.text)
            rows = self.db.conn().execute(
                'SELECT c."partition", c.kind, c."key", c.n, -bm25(rag_chunks_words) FROM rag_chunks_words'
                " JOIN rag_chunks c ON c.id = rag_chunks_words.rowid WHERE rag_chunks_words MATCH ?",
                (" OR ".join(f'"{term}"' for term in terms),))
            native = {ChunkRef(*row[:4]): row[4] for row in rows}
            hits = index.search(list(corpus.PARTITIONS), terms, match_all=False, limit=10_000)
            self.assertEqual({hit.chunk.ref for hit in hits}, set(native))
            for hit in hits:
                self.assertAlmostEqual(hit.rank, text_common.rank(hit.matched_terms, native[hit.chunk.ref]), places=9)
                compared += 1
        self.assertGreater(compared, 1000)

    def test_a_search_reads_a_partition_from_the_index_alone(self):
        for most_scored in (1, 1000):
            index = SqliteText(self.db, most_scored=most_scored)
            put(index, "a", "kettle parse_config", "kettle", "kettle")
            plans = self._plans(lambda: index.search(["p"], ["kettle"], keys=["a"]))
            whole = [plan for statement, plan in plans if "INDEXED BY" in statement]
            self.assertEqual(len(whole), 1)
            self.assertIn("USING COVERING INDEX rag_chunks_newest", whole[0])
            self.assertNotIn("TEMP B-TREE", whole[0])

    def test_a_partition_is_never_walked_to_look_its_chunks_up_among_those_found(self):
        index = SqliteText(self.db)
        put(index, "a", "kettle parse_config")
        plans = self._plans(lambda: index.search(["p"], ["kettle"], identifier_words=["rse_conf"]))
        looked_up = [plan for statement, plan in plans if "CROSS JOIN" in statement]
        self.assertEqual(len(looked_up), 3)
        for plan in looked_up:
            self.assertIn("SEARCH c USING INTEGER PRIMARY KEY", plan)

    def test_many_threads(self):
        index = SqliteText(self.db)
        failed = []

        def work(worker):
            try:
                for n in range(15):
                    put(index, f"w{worker}-{n}", f"kettle {worker} {n}")
                    index.search(["p"], ["kettle", str(worker)])
            except Exception as e:
                failed.append(e)

        threads = [threading.Thread(target=work, args=(worker,)) for worker in range(4)]
        for thread in threads:
            thread.start()
        for thread in threads:
            thread.join()
        self.assertEqual(failed, [])
        self.assertEqual(index.count("p"), 60)
        self._check()

    def test_a_search_that_fails_says_nothing_of_the_query(self):
        index = SqliteText(self.db)
        put(index, "a", "kettle")
        self.db.write(lambda conn: conn.execute("DROP TABLE rag_chunks_words"))
        with self.assertRaises(TextIndexError) as raised:
            index.search(["p"], ["secretword"])
        self.assertEqual(str(raised.exception), "sqlite_text_search_failed")
        self.assertTrue(raised.exception.__suppress_context__)
        self.assertEqual(self.sink.total(metrics.ADAPTER_ERRORS, adapter="sqlite_text", operation="search"), 1)

    def test_every_method_is_counted(self):
        index = SqliteText(self.db)
        put(index, "a", "kettle")
        index.search(["p"], ["kettle"])
        index.search(["p"], ["kettle"], kinds=[])
        index.chunks("p", "memory", "a")
        index.get([])
        index.version("p", "memory", "a")
        index.count("p")
        index.remove("p", "memory", "a")
        index.remove_partition("p")
        index.erase_deleted()
        for operation, times in (("ensure_schema", 1), ("put", 1), ("search", 2), ("chunks", 1), ("get", 1), ("version", 1),
                                 ("count", 1), ("remove", 1), ("remove_partition", 1), ("erase_deleted", 1)):
            counted = self.sink.total(metrics.ADAPTER_CALLS, adapter="sqlite_text", operation=operation)
            self.assertEqual(counted, times, operation)


if __name__ == "__main__":
    unittest.main()
