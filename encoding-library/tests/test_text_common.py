"""What the two text indexes share: phrases, candidates and the score."""
import math
import unittest

from encoding_library.adapters import text_common
from encoding_library.adapters.text_common import Candidate, Offer, Phrase
from encoding_library.core.types import Chunk, ChunkRef, StoredChunk


def ref(key, n=0):
    return ChunkRef("p", "memory", key, n)


class PlanTest(unittest.TestCase):
    def test_the_last_term_is_a_prefix_only_when_all_are_wanted(self):
        self.assertEqual(text_common.plan(["a1", "b1"], True, ()).phrases, (Phrase("a1"), Phrase("b1", True)))
        self.assertEqual(text_common.plan(["a1", "b1"], False, ()).phrases, (Phrase("a1"), Phrase("b1")))

    def test_a_repeated_last_term_stays_the_prefix(self):
        asked = text_common.plan(["a1", "b1", "a1"], True, ())
        self.assertEqual(asked.phrases, (Phrase("a1", True), Phrase("b1")))
        self.assertTrue(asked.holds(asked.matched("a12 b1")))

    def test_a_term_that_is_no_token_is_never_asked_for(self):
        for term in ("two words", 'a"b', "Upper", "", "a-b", "\x00", None):
            self.assertEqual(text_common.plan([term, "ok"], False, ()).phrases, (Phrase("ok"),))
            self.assertEqual(text_common.plan([term, "ok"], True, ()).phrases, ())

    def test_more_terms_than_the_stores_can_tell_apart_are_refused(self):
        terms = [f"t{n}" for n in range(text_common.MAX_PHRASES + 1)]
        self.assertEqual(len(text_common.plan(terms[:-1], False, ()).phrases), text_common.MAX_PHRASES)
        with self.assertRaises(ValueError):
            text_common.plan(terms, False, ())


class RowsTest(unittest.TestCase):
    def test_a_long_token_is_cut_between_characters(self):
        token = text_common.index_tokens("é" * 500)[0]
        self.assertEqual(token, "é" * (text_common.MAX_TOKEN_BYTES // 2))
        self.assertLessEqual(len(text_common.index_tokens("x" + "é" * 500)[0].encode("utf-8")), text_common.MAX_TOKEN_BYTES)

    def test_chunks_are_kept_by_number(self):
        self.assertEqual([row.n for row in text_common.rows([Chunk(2, "b"), Chunk(0, "a")])], [0, 2])
        with self.assertRaises(ValueError):
            text_common.rows([Chunk(1, "a"), Chunk(1, "b")])

    def test_only_a_plain_name_becomes_a_table(self):
        for name in ("a;b", 'a"b', "", "A", "1a", "a b", "a" * 49, None):
            with self.assertRaises(ValueError):
                text_common.table_name(name)


class WordHitsTest(unittest.TestCase):
    """A word index of `texts` that offers what `offers(wanted, most)` names."""

    def search(self, texts, terms, *, offers, limit=10, match_all=False, most_scored=10):
        self.asked = []
        plan = text_common.plan(terms, match_all, ())
        tokens = {key: text_common.index_tokens(text) for key, text in texts.items()}

        def frequencies(key):
            return tuple(sum(1 for t in tokens[key] if (t.startswith(p.lexeme) if p.prefix else t == p.lexeme))
                         for p in plan.phrases)

        def offered(wanted, most):
            self.asked.append((wanted, most))
            holding = [sum(1 for key in texts if frequencies(key)[i]) for i in range(len(plan.phrases))]
            return Offer([Candidate(ref(key), len(tokens[key]), frequencies(key)) for key in offers(wanted, most)],
                         sum(1 for key in texts if any(frequencies(key))), len(texts), sum(map(len, tokens.values())), holding)

        def get(refs):
            return [StoredChunk(r, texts[r.key]) for r in refs]

        return text_common.word_hits(offered, get, plan, limit, most_scored)

    def test_the_score_is_bm25(self):
        texts = {"a": "kettle kettle stove", "b": "kettle", "c": "a b c d", "d": "e f g h", "e": "i j k l"}
        hits = self.search(texts, ["kettle"], offers=lambda *_: ["a", "b"])
        idf, mean = math.log((5 - 2 + 0.5) / (2 + 0.5)), 16 / 5
        expected = {key: idf * tf * 2.2 / (tf + 1.2 * (0.25 + 0.75 * size / mean))
                    for key, tf, size in (("a", 2, 3), ("b", 1, 1))}
        for hit in hits:
            score = expected[hit.chunk.ref.key]
            self.assertAlmostEqual(hit.rank, 1 + score / (1 + score), places=12)
        self.assertEqual([hit.chunk.ref.key for hit in hits], sorted(expected, key=lambda key: -expected[key]))

    def test_the_index_is_asked_once_when_it_offers_everything(self):
        self.search({"a": "kettle", "b": "stove"}, ["kettle"], offers=lambda *_: ["a"])
        self.assertEqual(self.asked, [(10, 10)])

    def test_never_fewer_than_the_limit_are_scored(self):
        self.search({"a": "kettle"}, ["kettle"], offers=lambda *_: ["a"], limit=50, most_scored=10)
        self.assertEqual(self.asked, [(50, 50)])

    def test_candidates_that_do_not_hold_the_term_make_room_for_ones_that_do(self):
        start = "x" * text_common.MAX_TOKEN_BYTES
        texts = {f"k{n}": f"{start}{n}" for n in range(9)}
        hits = self.search(texts, [f"{start}8"], offers=lambda wanted, most: sorted(texts)[:most], limit=1, most_scored=2)
        self.assertEqual([hit.chunk.ref.key for hit in hits], ["k8"])
        self.assertEqual(self.asked, [(1, 2), (4, 8), (16, 32)])

    def test_a_candidate_gone_since_ends_the_search(self):
        hits = self.search({"a": "kettle", "b": "kettle"}, ["kettle"], offers=lambda *_: ["a"], limit=2, most_scored=1)
        self.assertEqual([hit.chunk.ref.key for hit in hits], ["a"])


if __name__ == "__main__":
    unittest.main()
