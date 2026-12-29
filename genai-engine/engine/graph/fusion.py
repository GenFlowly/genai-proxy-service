"""Hybrid ranking shared by both hosts (I-9 rule 31): keyword and vector
candidate lists over the one chunker's chunks, fused by reciprocal rank. The
Mac fuses FTS5 and SQLite vectors with it (hosts/mac/search.py); the cloud
fuses Milvus `like` matches and Milvus vector hits (hosts/cloud/routes/search.py).
"""
import re
from typing import Iterable

RRF_K = 60
_QUOTE_OR_STAR = re.compile(r'["*]')
# Words shorter than this match too much to be worth a keyword filter.
MIN_KEYWORD_CHARS = 2
MAX_KEYWORDS = 8
# A longer word is asked for by its beginning, so that a filter's length has a bound.
MAX_KEYWORD_CHARS = 100


def query_words(query: str, *, limit: int = MAX_KEYWORDS) -> list[str]:
    """The query's words for a keyword leg as they are written, longest first, each once whatever its case,
    without quotes, stars and a percent sign at the end, which a `like` pattern can't ask for (escape_like)."""
    seen: dict[str, str] = {}
    for word in (_QUOTE_OR_STAR.sub("", w).strip()[:MAX_KEYWORD_CHARS].rstrip("%") for w in query.split()):
        if len(word) >= MIN_KEYWORD_CHARS:
            seen.setdefault(word.lower(), word)
    return sorted(seen.values(), key=len, reverse=True)[:limit]


def reciprocal_rank_fusion(lists: list[list], k: int = RRF_K) -> list[tuple]:
    """(id, score, ranks) best first: each id scores the sum of 1 / (k + rank)
    over the lists it appears in; ranks are 1-based per list, None when absent."""
    scores: dict = {}
    for which, ids in enumerate(lists):
        for index, item in enumerate(ids):
            entry = scores.setdefault(item, [0.0, [None] * len(lists)])
            entry[0] += 1.0 / (k + index + 1)
            entry[1][which] = index + 1
    return sorted(((item, s, ranks) for item, (s, ranks) in scores.items()), key=lambda e: (-e[1], str(e[0])))


def escape_like(value: str) -> str:
    """A literal for a Milvus `like` pattern in a filter. In the pattern a backslash escapes a wildcard and is
    itself anywhere else; the string the pattern is in then escapes every backslash and quote. Percent signs
    at a pattern's end are a wildcard, escaped or not: the value must not end with one."""
    pattern = value.replace("%", "\\%").replace("_", "\\_")
    return pattern.replace("\\", "\\\\").replace('"', '\\"')


def spellings(word: str) -> list[str]:
    """What a `like` asks for to find a word in a text's case, for it compares letter by letter: the word as
    written, small, capitalised and in capitals, each once."""
    return list(dict.fromkeys((word, word.lower(), word.capitalize(), word.upper())))


def like_filter(field: str, words: Iterable[str]) -> str:
    """A Milvus expression matching rows whose `field` holds every word in one of its spellings (an infix match)."""
    return " and ".join("(" + " or ".join(f'{field} like "%{escape_like(s)}%"' for s in spellings(w)) + ")" for w in words)


def fuse_items(vector_items: list[dict], keyword_items: list[dict], *, key, top_n: int) -> list[dict]:
    """Two item lists, each best first, into one: fused order, an item found
    both ways once with its vector hit's fields. `match` says how it was found."""
    by_key: dict = {}
    for item in vector_items:
        by_key.setdefault(key(item), {**item, "match": "semantic"})
    for item in keyword_items:
        by_key.setdefault(key(item), {**item, "match": "keyword"})
    fused = reciprocal_rank_fusion([[key(i) for i in vector_items], [key(i) for i in keyword_items]])
    return [by_key[k] for k, _, _ in fused[:max(1, top_n)]]
