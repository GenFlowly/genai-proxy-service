"""What the SQLite and the Postgres text index share, so that neither drifts
from the other: the tokens a chunk is indexed under, what a put stores, the
phrases a search asks its index for, the score and the check every hit passes.

Both indexes hold core.search.terms.tokens of a chunk, cut here, never the
text as the store's own parser would split it. A token longer than
MAX_TOKEN_BYTES is indexed by its first MAX_TOKEN_BYTES bytes (Postgres
refuses a long lexeme), so an index may answer with a chunk that only shares
those bytes with the term: a hit is returned only when
core.search.terms.matched_terms of its text says it matches, and such a chunk
is offered as one that holds the term.

A search has two steps. The word index offers candidates: the matching chunks
that hold the most of the phrases, among those the ones holding the rarest,
among those the newest, then by key. It offers whole tiers of phrases held
until they fill the search's limit, and never more than `most_scored` chunks
(or the limit, when that is more): reading a chunk's frequencies is what a
search spends its time on, and a word that half of a large partition holds
would have every one of them read. The score then orders the candidates. So
the chunks holding the most distinct terms always come first, and within them
the best score does whenever the tiers offered hold `most_scored` chunks or
fewer; past that, the rarest and then the newest of the last tier are scored
and the others of that tier are not returned.

The score is bm25 with FTS5's constants and its floor for a term most chunks
hold, over statistics of the partitions searched (chunk count, mean length,
chunks holding each term): what another partition holds never moves a
ranking. It is computed here from integers the stores count, so the two give
a chunk the same score to the last bit and order a search identically. A term
counts at most MAX_TERM_FREQUENCY times in a chunk (a tsvector keeps no more
positions).

Text is stored without NUL and without unpaired surrogates (U+FFFD in their
place): Postgres holds neither and SQLite cannot encode the second. None of
the three is a word character, so the tokens are those of the text as given.
"""
import json
import math
import re
from dataclasses import dataclass, field
from typing import Any, Callable, Mapping, Optional, Sequence

from encoding_library.core.search import terms as search_terms
from encoding_library.core.types import Chunk, ChunkRef, StoredChunk, TextHit

MAX_TOKEN_BYTES = 256
MAX_NAME_CHARS = 48
MAX_TERM_FREQUENCY = 256
BM25_K1 = 1.2
BM25_B = 0.75
BM25_FLOOR_IDF = 1e-6
# A phrase is a bit of a signed 64-bit integer in Postgres.
MAX_PHRASES = 62
DEFAULT_MOST_SCORED = 1000
OFFER_GROWTH = 4

_UNSTORABLE = re.compile("[\x00\ud800-\udfff]")
# What a stored token is made of: a lowercased run of word characters.
_INDEXABLE = re.compile("[a-z0-9_\u0080-\ud7ff\ue000-\U0010ffff]+")
_NAME = re.compile(r"[a-z_][a-z0-9_]*")


class TextIndexError(Exception):
    """A text index call that failed. `code` is a short, stable word and the
    whole message: nothing of the data, the query or the connection is in it."""

    def __init__(self, code: str, *, retriable: bool = False):
        super().__init__(code)
        self.code = code
        self.retriable = retriable


def table_name(name: str) -> str:
    """A table name that is safe to write into a statement."""
    if not isinstance(name, str) or len(name) > MAX_NAME_CHARS or not _NAME.fullmatch(name):
        raise ValueError("a table name is lowercase letters, digits and underscores")
    return name


def storable(text: Optional[str]) -> str:
    return _UNSTORABLE.sub("\ufffd", text or "")


def _stored(value: Any) -> Any:
    if isinstance(value, str):
        return storable(value)
    if isinstance(value, Mapping):
        return {storable(str(k)): _stored(v) for k, v in value.items()}
    if isinstance(value, (list, tuple)):
        return [_stored(v) for v in value]
    return value


def meta_json(meta: Optional[Mapping[str, Any]]) -> str:
    return json.dumps(_stored(dict(meta or {})), default=str, allow_nan=False, ensure_ascii=False)


def meta_of(raw: Any) -> dict:
    if isinstance(raw, Mapping):
        return dict(raw)
    return json.loads(raw) if raw else {}


def _cut(token: str) -> str:
    raw = token.encode("utf-8")
    return token if len(raw) <= MAX_TOKEN_BYTES else raw[:MAX_TOKEN_BYTES].decode("utf-8", "ignore")


def index_tokens(text: str) -> list[str]:
    """The tokens of a chunk as both indexes hold them, in the order written."""
    return [_cut(token) for token in search_terms.tokens(text)]


@dataclass(frozen=True)
class Row:
    n: int
    text: str = field(repr=False)
    tokens: tuple[str, ...] = field(repr=False)
    idents: str = field(repr=False)


def rows(chunks: Sequence[Chunk]) -> list[Row]:
    """What a put stores for each chunk, in chunk order."""
    out: dict[int, Row] = {}
    for chunk in chunks:
        if chunk.n in out:
            raise ValueError("an item's chunks are numbered once each")
        text = storable(chunk.text)
        out[chunk.n] = Row(int(chunk.n), text, tuple(index_tokens(text)), " ".join(search_terms.identifiers(text)))
    return [out[n] for n in sorted(out)]


@dataclass(frozen=True)
class Wanted:
    """A filter on a column. `values` None: no filter. `null`: rows without a
    value pass too (the filter named None)."""
    values: Optional[tuple[str, ...]] = None
    null: bool = False

    @property
    def nothing(self) -> bool:
        return self.values is not None and not self.values and not self.null


def wanted(values: Optional[Sequence[Optional[str]]]) -> Wanted:
    if values is None:
        return Wanted()
    return Wanted(tuple(dict.fromkeys(v for v in values if v is not None)), any(v is None for v in values))


@dataclass(frozen=True)
class Phrase:
    lexeme: str = field(repr=False)
    prefix: bool = False


@dataclass(frozen=True)
class Plan:
    """One search. `phrases` is what the word index is asked for, empty when
    no chunk can hold what was asked; `words` what the identifier index is."""
    terms: tuple[str, ...] = field(repr=False)
    match_all: bool
    phrases: tuple[Phrase, ...]
    words: tuple[str, ...] = field(repr=False)

    @property
    def least(self) -> int:
        """The fewest phrases a chunk must hold."""
        return len(self.phrases) if self.match_all else 1

    def matched(self, text: str) -> int:
        return search_terms.matched_terms(text, self.terms, prefix_last=self.match_all)

    def holds(self, matched: int) -> bool:
        return matched == len(set(self.terms)) if self.match_all else matched > 0


def _lexeme(term: str) -> Optional[str]:
    return _cut(term) if isinstance(term, str) and _INDEXABLE.fullmatch(term) else None


def plan(terms: Sequence[str], match_all: bool, identifier_words: Sequence[str]) -> Plan:
    terms = tuple(terms)
    distinct = tuple(dict.fromkeys(terms))
    if len(distinct) > MAX_PHRASES:
        raise ValueError(f"a search has at most {MAX_PHRASES} distinct terms")
    lexemes = {term: _lexeme(term) for term in distinct}
    phrases: list[Phrase] = []
    if match_all and all(lexeme is not None for lexeme in lexemes.values()):
        phrases = [Phrase(lexeme, term == terms[-1]) for term, lexeme in lexemes.items()]
    elif not match_all:
        phrases = [Phrase(lexeme) for lexeme in lexemes.values() if lexeme is not None]
    words = tuple(dict.fromkeys(identifier_words))
    if any(not isinstance(word, str) or storable(word) != word for word in words):
        words = ()
    return Plan(terms, bool(match_all), tuple(dict.fromkeys(phrases)), words)


@dataclass(frozen=True)
class Candidate:
    """A chunk the word index offers: its length in tokens and how often it holds each phrase."""
    ref: ChunkRef
    tokens: int
    frequencies: tuple[int, ...]

    @property
    def held(self) -> int:
        return sum(1 for frequency in self.frequencies if frequency > 0)


@dataclass(frozen=True)
class Offer:
    """The word index's answer: its candidates, how many chunks match in all,
    and the statistics of the partitions searched, filters aside. `holding`:
    the chunks holding each phrase."""
    candidates: Sequence[Candidate]
    matching: int
    chunks: int
    tokens: int
    holding: Sequence[int]


def _best_first(offer: Offer) -> list[tuple[Candidate, float]]:
    if not offer.candidates:
        return []
    idf = []
    for held in offer.holding:
        value = math.log((offer.chunks - held + 0.5) / (held + 0.5))
        idf.append(value if value > 0.0 else BM25_FLOOR_IDF)
    mean_tokens = offer.tokens / offer.chunks

    def score(candidate: Candidate) -> float:
        length = BM25_K1 * (1.0 - BM25_B + BM25_B * candidate.tokens / mean_tokens)
        total = 0.0
        for weight, frequency in zip(idf, candidate.frequencies):
            frequency = min(frequency, MAX_TERM_FREQUENCY)
            total += weight * (frequency * (BM25_K1 + 1.0)) / (frequency + length)
        return total

    scored = [(candidate, score(candidate)) for candidate in offer.candidates]
    scored.sort(key=lambda cs: (-cs[0].held, -cs[1], *cs[0].ref.item, cs[0].ref.n))
    return scored


def rank(matched: int, score: float) -> float:
    """Orders a search's word hits: more distinct terms first, then the score."""
    return matched + score / (1.0 + score) if score > 0 else float(matched)


def stored_chunk(partition, kind, key, n, text, version, scope, parent, created_at, meta) -> StoredChunk:
    return StoredChunk(ChunkRef(partition, kind, key, int(n)), text, int(version), scope, parent, created_at, meta_of(meta))


def in_order(refs: Sequence[ChunkRef], found: Sequence[StoredChunk]) -> list[StoredChunk]:
    by_ref = {chunk.ref: chunk for chunk in found}
    return [by_ref[ref] for ref in refs if ref in by_ref]


def word_hits(offered: Callable[[int, int], Offer], get: Callable[[Sequence[ChunkRef]], Sequence[StoredChunk]],
              asked: Plan, limit: int, most_scored: int) -> list[TextHit]:
    """The word index's hits that hold the terms, best first. `offered(wanted,
    most)` is the index's Offer: whole tiers until `wanted` chunks, at most `most`."""
    wanted, most = limit, max(limit, most_scored)
    while True:
        offer = offered(wanted, most)
        hits: list[TextHit] = []
        ordered = _best_first(offer)
        at = 0
        while at < len(ordered) and len(hits) < limit:
            batch = ordered[at:at + limit - len(hits)]
            at += len(batch)
            stored = {chunk.ref: chunk for chunk in get([candidate.ref for candidate, _ in batch])}
            for candidate, score in batch:
                chunk = stored.get(candidate.ref)
                matched = asked.matched(chunk.text) if chunk is not None else 0
                if asked.holds(matched):
                    hits.append(TextHit(chunk, rank(matched, score), matched))
        if len(hits) >= limit or max(wanted, len(ordered)) >= offer.matching:
            return sorted(hits, key=lambda hit: -hit.matched_terms)
        # Candidates that only share a cut token's first bytes with a term took the places of chunks that hold it.
        wanted, most = wanted * OFFER_GROWTH, most * OFFER_GROWTH


def identifier_hits(found: Sequence[StoredChunk], asked: Plan, hits: list[TextHit], limit: int) -> list[TextHit]:
    """`hits`, then the identifier index's chunks that are not among them, while there is room."""
    seen = {hit.chunk.ref for hit in hits}
    for chunk in found:
        if len(hits) >= limit:
            break
        if chunk.ref not in seen:
            seen.add(chunk.ref)
            hits.append(TextHit(chunk, 0.0, asked.matched(chunk.text)))
    return hits
