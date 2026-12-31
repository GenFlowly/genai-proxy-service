"""Whether two stacks answered one search alike, and if not, why.

Both stacks rank by words to the last bit (tests/test_text_index_conformance.py),
so a result can only differ through the vector leg: the Mac keeps float16
vectors, Milvus float32 ones behind an approximate index. `unexplained` holds
every difference to that. It compares the whole of both answers, not their
first ten, and accepts of the vector legs only

* two hits in another order whose cosines are a NEAR_TIE apart;
* a hit one leg lacks, whose cosine is within EPS of the floor, or of the
  last hit of a leg that is full.

The fused order follows from the two legs' orders, so two answers with nothing
unexplained differ by near-ties and by nothing else.
"""
from dataclasses import dataclass, replace
from typing import Hashable, Optional, Sequence

from encoding_library.core.search.policy import GRANULARITY_CHUNK, Policy
from encoding_library.core.types import Hit, SearchResult

# What a unit vector's cosine moves by in float16 (adapters.sqlite_vectors), and two of them against each other.
EPS = 1e-3
NEAR_TIE = 2 * EPS
FIRST, TOP = 5, 10


def names(result: SearchResult, policy: Policy, count: Optional[int] = None) -> list[Hashable]:
    """What the policy counts as one result: an item, or a chunk of it."""
    by_chunk = policy.granularity == GRANULARITY_CHUNK
    return [hit.ref if by_chunk else hit.ref.item for hit in result.hits[:count]]


def _shown(result: SearchResult, count: Optional[int] = None) -> list:
    return [replace(item, score=None, meta=dict(item.meta)) for item in result.items[:count]]


@dataclass(frozen=True)
class Comparison:
    """`first`: the first five are the same results in the same order, shown
    alike. `shared`: how many of the longer answer's first ten both have, and
    `of`, how many that answer has. `reasons`: what is not a near-tie."""
    first: bool
    ten: bool
    shared: int
    of: int
    reasons: tuple[str, ...]


def _leg(result: SearchResult, units: Sequence[Hashable], rank: str) -> dict[Hashable, Hit]:
    """A leg's hits by unit, in the leg's order."""
    found = [(getattr(hit, rank), unit, hit) for unit, hit in zip(units, result.hits) if getattr(hit, rank) is not None]
    return {unit: hit for _, unit, hit in sorted(found, key=lambda f: f[0])}


def leg_is_full(result: SearchResult, candidates: int) -> bool:
    """Whether the vector leg was cut at `candidates`. A search that answers by
    chunk shows every hit of its leg; the leg is the same under every policy."""
    return sum(hit.vector_rank is not None for hit in result.hits) >= candidates


def _lacks(mine: dict, theirs: dict, floor: float, full: bool, whose: str) -> list[str]:
    """The hits of a vector leg the other one lacks, but for those at its edge."""
    out = []
    last = min((hit.cosine for hit in theirs.values()), default=None) if full else None
    for unit, hit in mine.items():
        if unit in theirs or hit.cosine <= floor + EPS:
            continue
        if last is not None and hit.cosine <= last + EPS:
            continue
        out.append(f"{whose} lacks {unit} at {hit.cosine:.5f} (cut at {last}, the floor {floor})")
    return out


def _misordered(mine: dict, theirs: dict) -> list[str]:
    both = [unit for unit in mine if unit in theirs]
    place = {unit: at for at, unit in enumerate(theirs)}
    out = []
    for at, unit in enumerate(both):
        for later in both[at + 1:]:
            if place[later] < place[unit] and abs(mine[unit].cosine - mine[later].cosine) > NEAR_TIE:
                out.append(f"{unit} and {later} change places at {mine[unit].cosine:.5f} and {mine[later].cosine:.5f}")
    return out


def unexplained(a: SearchResult, b: SearchResult, policy: Policy, floor: float, full: tuple[bool, bool]) -> list[str]:
    """`full`: whether each one's vector leg was cut at the candidates."""
    out = [] if a.mode == b.mode else [f"mode {a.mode} and {b.mode}"]
    units_a, units_b = names(a, policy), names(b, policy)
    meaning_a, meaning_b = _leg(a, units_a, "vector_rank"), _leg(b, units_b, "vector_rank")
    words_a, words_b = _leg(a, units_a, "keyword_rank"), _leg(b, units_b, "keyword_rank")
    out += _lacks(meaning_a, meaning_b, floor, full[1], "the second")
    out += _lacks(meaning_b, meaning_a, floor, full[0], "the first")
    out += _misordered(meaning_a, meaning_b)
    # A hit of too few words stays only while the vector leg has it too: only such a one may be in one keyword leg alone.
    edge = set(meaning_a) ^ set(meaning_b)
    order_a = [unit for unit in words_a if unit in words_b]
    if order_a != [unit for unit in words_b if unit in words_a]:
        out.append("the keyword legs are in another order")
    for unit in set(words_a) ^ set(words_b):
        if unit not in edge or (words_a.get(unit) or words_b[unit]).matched_terms >= policy.min_terms:
            out.append(f"one keyword leg lacks {unit}")
    shown_a, shown_b = dict(zip(units_a, zip(a.hits, _shown(a)))), dict(zip(units_b, zip(b.hits, _shown(b))))
    for unit in shown_a.keys() & shown_b.keys():
        (hit_a, item_a), (hit_b, item_b) = shown_a[unit], shown_b[unit]
        if hit_a.cosine is not None and hit_b.cosine is not None and abs(hit_a.cosine - hit_b.cosine) > EPS:
            out.append(f"{unit} is at {hit_a.cosine:.5f} and at {hit_b.cosine:.5f}")
        if hit_a.match != hit_b.match and unit not in edge:
            out.append(f"{unit} is a {hit_a.match} and a {hit_b.match} match")
        # An item found by meaning alone shows its nearest chunk: another one where two are as near.
        if hit_a.ref == hit_b.ref and replace(item_a, match="") != replace(item_b, match=""):
            out.append(f"{unit} is shown in two ways")
        if hit_a.ref != hit_b.ref and (hit_a.keyword_rank is not None and hit_b.keyword_rank is not None):
            out.append(f"{unit} shows another chunk")
    return out


def compare(a: SearchResult, b: SearchResult, policy: Policy, floor: float, full: tuple[bool, bool]) -> Comparison:
    top_a, top_b = names(a, policy, TOP), names(b, policy, TOP)
    return Comparison(first=_shown(a, FIRST) == _shown(b, FIRST) and top_a[:FIRST] == top_b[:FIRST],
                      ten=top_a == top_b, shared=len(set(top_a) & set(top_b)), of=max(len(top_a), len(top_b)),
                      reasons=tuple(unexplained(a, b, policy, floor, full)))
