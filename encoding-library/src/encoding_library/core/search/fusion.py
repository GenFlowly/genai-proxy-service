"""Reciprocal rank fusion: how the keyword and the vector leg become one list."""
from typing import Hashable, Sequence


def reciprocal_rank_fusion(lists: Sequence[Sequence[Hashable]], k: int = 60) -> list[tuple]:
    """(id, score, ranks) best first: each id scores the sum of 1 / (k + rank)
    over the lists it appears in; ranks are 1-based per list, None when absent.
    Ties keep the order of first appearance (first list first)."""
    scores: dict = {}
    order: dict = {}
    for which, ids in enumerate(lists):
        for index, item in enumerate(ids):
            entry = scores.get(item)
            if entry is None:
                entry = scores[item] = [0.0, [None] * len(lists)]
                order[item] = len(order)
            if entry[1][which] is None:
                entry[0] += 1.0 / (k + index + 1)
                entry[1][which] = index + 1
    return sorted(((item, s, ranks) for item, (s, ranks) in scores.items()), key=lambda e: (-e[1], order[e[0]]))
