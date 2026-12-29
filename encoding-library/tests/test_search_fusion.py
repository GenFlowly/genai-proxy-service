"""core.search.fusion: reciprocal rank fusion of ordered lists."""
import random
import unittest

from encoding_library.core.search.fusion import reciprocal_rank_fusion


class FusionTest(unittest.TestCase):
    def test_an_id_scores_the_sum_of_its_reciprocal_ranks(self):
        fused = reciprocal_rank_fusion([["a", "b", "c"], ["c", "a", "d"]])
        self.assertEqual([entry[0] for entry in fused], ["a", "c", "b", "d"])
        by_id = {item: (score, ranks) for item, score, ranks in fused}
        self.assertAlmostEqual(by_id["a"][0], 1 / 61 + 1 / 62)
        self.assertAlmostEqual(by_id["c"][0], 1 / 63 + 1 / 61)
        self.assertAlmostEqual(by_id["b"][0], 1 / 62)
        self.assertAlmostEqual(by_id["d"][0], 1 / 63)
        self.assertEqual({item: ranks for item, (_, ranks) in by_id.items()},
                         {"a": [1, 2], "c": [3, 1], "b": [2, None], "d": [None, 3]})

    def test_k_is_the_constant_added_to_every_rank(self):
        self.assertEqual(reciprocal_rank_fusion([["a", "b"]], k=1), [("a", 0.5, [1]), ("b", 1 / 3, [2])])
        (first, *_), (wide, *_) = (reciprocal_rank_fusion([["a", "b"], ["b"]], k=k) for k in (1, 1000))
        self.assertEqual((first[0], wide[0]), ("b", "b"))

    def test_ties_keep_the_order_of_first_appearance(self):
        self.assertEqual([e[0] for e in reciprocal_rank_fusion([["a", "b"], ["b", "a"]])], ["a", "b"])
        self.assertEqual([e[0] for e in reciprocal_rank_fusion([["b", "a"], ["a", "b"]])], ["b", "a"])
        self.assertEqual([e[0] for e in reciprocal_rank_fusion([["x"], ["y"]])], ["x", "y"])
        self.assertEqual([e[0] for e in reciprocal_rank_fusion([[], ["y", "z"]])], ["y", "z"])

    def test_no_lists_or_empty_lists_fuse_to_nothing(self):
        self.assertEqual(reciprocal_rank_fusion([]), [])
        self.assertEqual(reciprocal_rank_fusion([[], []]), [])

    def test_an_empty_list_leaves_the_other_as_it_is(self):
        fused = reciprocal_rank_fusion([["a", "b", "c"], []])
        self.assertEqual([(item, ranks) for item, _, ranks in fused], [("a", [1, None]), ("b", [2, None]), ("c", [3, None])])

    def test_an_id_repeated_in_one_list_counts_once_at_its_first_rank(self):
        (item, score, ranks), = reciprocal_rank_fusion([["a", "a", "a"]], k=1)
        self.assertEqual((item, score, ranks), ("a", 0.5, [1]))

    def test_any_number_of_lists_and_any_hashable_id(self):
        first, second = ("p", "memory", "k1"), ("p", "memory", "k2")
        fused = reciprocal_rank_fusion([[first, second], [second], [second, first]], k=10)
        self.assertEqual(fused[0][0], second)
        self.assertEqual(fused[0][2], [2, 1, 1])
        self.assertAlmostEqual(fused[0][1], 1 / 12 + 1 / 11 + 1 / 11)
        self.assertEqual(fused[1][2], [1, None, 2])

    def test_the_inputs_are_not_changed(self):
        lists = [["a", "b"], ["b", "c"]]
        reciprocal_rank_fusion(lists)
        self.assertEqual(lists, [["a", "b"], ["b", "c"]])

    def test_found_by_both_lists_beats_found_by_one_at_the_worse_rank_or_later(self):
        rng = random.Random(749)
        for _ in range(500):
            ids = list(range(rng.randint(1, 60)))
            first = rng.sample(ids, rng.randint(0, len(ids)))
            second = rng.sample(ids, rng.randint(0, len(ids)))
            fused = reciprocal_rank_fusion([first, second], k=rng.choice((1, 5, 60, 1000)))
            self.assertEqual({e[0] for e in fused}, set(first) | set(second))
            scores = [e[1] for e in fused]
            self.assertEqual(scores, sorted(scores, reverse=True))
            place = {item: n for n, (item, _, _) in enumerate(fused)}
            for item, _, (a, b) in fused:
                self.assertEqual(a, first.index(item) + 1 if item in first else None)
                self.assertEqual(b, second.index(item) + 1 if item in second else None)
                if a is None or b is None:
                    continue
                for other, _, (c, d) in fused:
                    if (c is None) != (d is None) and (c or d) >= max(a, b):
                        self.assertLess(place[item], place[other])

    def test_a_better_rank_in_one_list_with_the_other_equal_never_ranks_lower(self):
        fused = reciprocal_rank_fusion([["a", "b", "c"], ["a", "b", "c"]])
        self.assertEqual([e[0] for e in fused], ["a", "b", "c"])
        self.assertTrue(fused[0][1] > fused[1][1] > fused[2][1])


if __name__ == "__main__":
    unittest.main()
