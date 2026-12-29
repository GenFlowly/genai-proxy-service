"""The hybrid ranking both hosts share (graph.fusion, I-9 rule 31). Run with
`python -m unittest tests.test_fusion`."""
import unittest

from graph import fusion


class FusionTest(unittest.TestCase):
    def test_an_item_in_both_lists_ranks_first(self):
        fused = fusion.reciprocal_rank_fusion([[1, 2, 3], [3, 4]])
        self.assertEqual(fused[0][0], 3)
        self.assertEqual(fused[0][2], [3, 1])
        self.assertEqual([f[0] for f in fused], [3, 1, 2, 4])

    def test_query_words_drop_quotes_stars_and_one_letter_words(self):
        self.assertEqual(fusion.query_words('a "tax" return* return'), ["return", "tax"])
        self.assertEqual(fusion.query_words("  "), [])
        self.assertEqual(fusion.query_words("50%off 100% 5% %%"), ["50%off", "100"])

    def test_query_words_are_as_written_once_each_and_bounded(self):
        self.assertEqual(fusion.query_words("Lisbon lisbon iPhone LISBON"), ["Lisbon", "iPhone"])
        long = [f"{n}" + "a" * 500 for n in range(20)]
        self.assertEqual(fusion.query_words(" ".join(long)), [word[:fusion.MAX_KEYWORD_CHARS] for word in long[:fusion.MAX_KEYWORDS]])
        self.assertEqual(fusion.query_words("a" * (fusion.MAX_KEYWORD_CHARS - 1) + "%b"), ["a" * (fusion.MAX_KEYWORD_CHARS - 1)])

    def test_a_word_is_asked_for_in_the_cases_people_write_once_each(self):
        for word, spellings in (("lisbon", ["lisbon", "Lisbon", "LISBON"]), ("iPhone", ["iPhone", "iphone", "Iphone", "IPHONE"]),
                                ("2041", ["2041"]), ("日本", ["日本"]), ("NASA", ["NASA", "nasa", "Nasa"])):
            self.assertEqual(fusion.spellings(word), spellings)

    def test_the_like_filter_requires_every_word_and_escapes_it(self):
        self.assertEqual(fusion.like_filter("note_value", ["100", '5%"6']),
                         '(note_value like "%100%") and (note_value like "%5\\\\%\\"6%")')
        self.assertEqual(fusion.like_filter("text", ["Tea"]), '(text like "%Tea%" or text like "%tea%" or text like "%TEA%")')

    def test_items_found_both_ways_answer_once_as_the_vector_hit(self):
        vector = [{"type": "notes", "key": "N1", "score": 0.9}, {"type": "notes", "key": "N2", "score": 0.5}]
        keyword = [{"type": "notes", "key": "N3", "score": 0.0}, {"type": "notes", "key": "N2", "score": 0.0}]
        fused = fusion.fuse_items(vector, keyword, key=lambda i: (i["type"], i["key"]), top_n=10)
        self.assertEqual([(i["key"], i["match"]) for i in fused], [("N2", "semantic"), ("N1", "semantic"), ("N3", "keyword")])
        self.assertEqual(fused[0]["score"], 0.5)
        self.assertEqual(len(fusion.fuse_items(vector, keyword, key=lambda i: i["key"], top_n=1)), 1)

    def test_keyword_only_answers_when_there_are_no_vectors(self):
        fused = fusion.fuse_items([], [{"key": "a"}, {"key": "b"}], key=lambda i: i["key"], top_n=5)
        self.assertEqual([(i["key"], i["match"]) for i in fused], [("a", "keyword"), ("b", "keyword")])


if __name__ == "__main__":
    unittest.main()
