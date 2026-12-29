"""The text indexes against one suite (tests/conformance/text_index.py), and
against each other over one corpus: what offline finds is what the cloud finds."""
import os
import tempfile
import unittest

import text_fixtures as fx
from conformance import corpus
from conformance.text_index import TextIndexConformance
from encoding_library.adapters.memory import MemoryText
from encoding_library.adapters.postgres_text import PostgresText
from encoding_library.adapters.sqlite_db import Database
from encoding_library.adapters.sqlite_text import SqliteText
from encoding_library.core import metrics
from encoding_library.core.search import terms as search_terms


class _Strict(TextIndexConformance):
    def setUp(self):
        metrics.set_sink(metrics.MemorySink(), strict=True)
        self.addCleanup(metrics.set_sink, metrics.NullSink())
        super().setUp()


class MemoryTextConformance(_Strict, unittest.TestCase):
    adapter = MemoryText

    def make(self):
        return MemoryText()


class SqliteTextInMemoryConformance(_Strict, unittest.TestCase):
    adapter = SqliteText

    def make(self):
        db = Database(":memory:")
        self.addCleanup(db.close)
        return SqliteText(db)


class SqliteTextFileConformance(_Strict, unittest.TestCase):
    adapter = SqliteText

    def make(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        db = Database(os.path.join(folder.name, "index.sqlite"))
        self.addCleanup(db.close)
        return SqliteText(db)


@unittest.skipUnless(fx.postgres_dsn(), fx.SKIP_REASON)
class PostgresTextConformance(_Strict, unittest.TestCase):
    adapter = PostgresText

    dsn = staticmethod(fx.postgres_dsn)

    @classmethod
    def setUpClass(cls):
        cls.sandbox = fx.PostgresSandbox(cls.dsn())
        cls.addClassCleanup(cls.sandbox.close)
        cls.index_kept = cls.sandbox.index()
        cls.index_kept.ensure_schema()

    def make(self):
        self.sandbox.empty()
        return self.index_kept


@unittest.skipUnless(fx.pooler_dsn(), fx.POOLER_SKIP_REASON)
class PostgresTextBehindAPoolerConformance(PostgresTextConformance):
    dsn = staticmethod(fx.pooler_dsn)


EVERYTHING = 100_000
TOP = 10
LEAST_SHARED = 9


def _ask(index, query, *, partitions=corpus.PARTITIONS, match_all=True, limit=EVERYTHING, **filters):
    return index.search(list(partitions), search_terms.query_terms(query.text), match_all=match_all, limit=limit,
                        identifier_words=search_terms.identifier_words(query.text), **filters)


def _asked():
    for query in corpus.queries():
        for match_all in (True, False):
            yield query, match_all


def _matched(hits) -> dict:
    return {hit.chunk.ref: hit.matched_terms for hit in hits}


def _ranked(hits) -> list:
    return [(hit.chunk.ref, hit.rank) for hit in hits]


class CorpusTest(unittest.TestCase):
    def test_the_corpus_is_the_same_every_time(self):
        docs = corpus.documents()
        self.assertEqual(corpus.fingerprint(docs), corpus.fingerprint(corpus.documents()))
        self.assertEqual(corpus.fingerprint(docs)[:16], "b8eb558d9cfaa3b9")
        self.assertEqual({d.doc.partition for d in docs}, set(corpus.PARTITIONS))
        self.assertEqual({d.doc.kind for d in docs}, set(corpus.KINDS))

    def test_every_query_finds_something_but_the_ones_that_should_not(self):
        index = MemoryText()
        corpus.load(index)
        for query, match_all in _asked():
            if match_all or query.shape != corpus.SHAPE_PREFIX:
                with self.subTest(query=query.text, match_all=match_all):
                    self.assertEqual(bool(_ask(index, query, match_all=match_all)), query.shape != corpus.SHAPE_NOTHING)


class SqliteFindsWhatTheReferenceFindsTest(unittest.TestCase):
    def test_the_same_chunks_with_the_same_terms(self):
        db = Database(":memory:")
        self.addCleanup(db.close)
        reference, index = MemoryText(), SqliteText(db)
        self.assertEqual(corpus.load(reference), corpus.load(index))
        for query, match_all in _asked():
            with self.subTest(query=query.text, match_all=match_all):
                self.assertEqual(_matched(_ask(index, query, match_all=match_all)),
                                 _matched(_ask(reference, query, match_all=match_all)))


@unittest.skipUnless(fx.postgres_dsn(), fx.SKIP_REASON)
class SqliteAndPostgresAgreeTest(unittest.TestCase):
    dsn = staticmethod(fx.postgres_dsn)

    @classmethod
    def setUpClass(cls):
        cls.sandbox = fx.PostgresSandbox(cls.dsn())
        cls.addClassCleanup(cls.sandbox.close)
        cls.db = Database(":memory:")
        cls.addClassCleanup(cls.db.close)
        cls.postgres, cls.sqlite = cls.sandbox.index(), SqliteText(cls.db)
        cls.postgres.ensure_schema()
        corpus.load(cls.postgres)
        corpus.load(cls.sqlite)

    def test_they_hold_the_same_chunks(self):
        for document in corpus.documents():
            item = (document.doc.partition, document.doc.kind, document.doc.key)
            self.assertEqual(self.postgres.chunks(*item), self.sqlite.chunks(*item))

    def test_they_find_the_same_chunks_with_the_same_terms(self):
        for query, match_all in _asked():
            with self.subTest(query=query.text, match_all=match_all):
                self.assertEqual(_matched(_ask(self.postgres, query, match_all=match_all)),
                                 _matched(_ask(self.sqlite, query, match_all=match_all)))

    def test_their_best_ten_are_the_same(self):
        for query, match_all in _asked():
            with self.subTest(query=query.text, match_all=match_all):
                mine = {hit.chunk.ref for hit in _ask(self.postgres, query, match_all=match_all, limit=TOP)}
                theirs = {hit.chunk.ref for hit in _ask(self.sqlite, query, match_all=match_all, limit=TOP)}
                self.assertEqual(len(mine), len(theirs))
                self.assertGreaterEqual(len(mine & theirs), min(LEAST_SHARED, len(theirs)))

    def test_they_rank_alike_to_the_last_bit(self):
        filters = ({}, {"partitions": corpus.PARTITIONS[1:2]}, {}, {"kinds": ["memory", "part"]},
                   {"scopes": [None, "project-red"]},
                   {"parents": ["folder-one"], "partitions": corpus.PARTITIONS[:2]},
                   {"keys": [f"{kind}-{n:04d}" for kind in corpus.KINDS for n in range(0, 300, 3)]})
        for turn, (query, match_all) in enumerate(_asked()):
            asked = filters[turn % len(filters)]
            with self.subTest(query=query.text, match_all=match_all, **asked):
                self.assertEqual(_ranked(_ask(self.postgres, query, match_all=match_all, **asked)),
                                 _ranked(_ask(self.sqlite, query, match_all=match_all, **asked)))

    def test_they_score_the_same_chunks_when_they_score_only_some(self):
        few = 7
        postgres, sqlite = self.sandbox.index(most_scored=few), SqliteText(self.db, most_scored=few)
        cut = 0
        for turn, (query, match_all) in enumerate(_asked()):
            asked = {"match_all": match_all, "limit": (1, 5, 12)[turn % 3],
                     "kinds": ["conversation"] if turn % 5 == 0 else None}
            with self.subTest(query=query.text, **asked):
                found = _ranked(_ask(sqlite, query, **asked))
                self.assertEqual(_ranked(_ask(postgres, query, **asked)), found)
                cut += found != _ranked(_ask(self.sqlite, query, **asked))
        self.assertGreater(cut, 0, "no query had more chunks than are scored")


@unittest.skipUnless(fx.pooler_dsn(), fx.POOLER_SKIP_REASON)
class SqliteAndPostgresBehindAPoolerAgreeTest(SqliteAndPostgresAgreeTest):
    dsn = staticmethod(fx.pooler_dsn)


if __name__ == "__main__":
    unittest.main()
