"""What a search of the unified index finds, given by the test: ports.cloud.rag.search
without an index, as far as its callers ask of it."""
from unittest.mock import MagicMock

from ports.cloud.rag import Answer, Found


def hits(scores: dict, kind: str = "memory", texts=None, parents=None) -> MagicMock:
    """`scores`: {key: cosine}. It holds the floor, the caller's `keep` and the number asked for."""
    def search(customer_id, query, *, use, kinds, top_n, floor=None, default_floor=None, keep=lambda found: True, **_):
        least = floor if floor is not None else default_floor or 0.0
        found = [Found(customer_id, kind, key, (parents or {}).get(key), "", (texts or {}).get(key, key), "", score, "semantic", "", {})
                 for key, score in scores.items() if score >= least and kind in kinds]
        return Answer(sorted(filter(keep, found), key=lambda one: -one.cosine)[:top_n], "semantic_only")

    return MagicMock(side_effect=search)
