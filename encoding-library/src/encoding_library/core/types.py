"""The records every port, adapter and host exchanges.

A partition is whose data it is (a customer id in the cloud, a partition of
the Mac's store). A kind is a host-registered document type. A key names one
item of a kind; `version` orders its revisions (a later one supersedes an
earlier one everywhere). A chunk is the n-th piece the chunker cut the item's
text into.

The repr of a record shows no text, title, metadata or vector: a record in an
error message or a log line would carry it there.
"""
from dataclasses import dataclass, field
from typing import Any, Mapping, Optional, Sequence

MATCH_SEMANTIC = "semantic"
MATCH_KEYWORD = "keyword"
MATCH_BOTH = "both"

# A key of Doc.meta. True: the item is found by its words and is never embedded.
WORDS_ONLY = "words_only"

MODE_HYBRID = "hybrid"
MODE_KEYWORD_ONLY = "keyword_only"
MODE_SEMANTIC_ONLY = "semantic_only"


@dataclass(frozen=True)
class Doc:
    partition: str
    kind: str
    key: str
    text: str = field(repr=False)
    version: int = 0
    created_at: Optional[str] = None
    scope: Optional[str] = None
    parent: Optional[str] = None
    meta: Mapping[str, Any] = field(default_factory=dict, repr=False)


@dataclass(frozen=True)
class Chunk:
    n: int
    text: str = field(repr=False)


@dataclass(frozen=True)
class ChunkRef:
    partition: str
    kind: str
    key: str
    n: int

    @property
    def item(self) -> tuple[str, str, str]:
        return (self.partition, self.kind, self.key)


@dataclass(frozen=True)
class StoredChunk:
    ref: ChunkRef
    text: str = field(repr=False)
    version: int = 0
    scope: Optional[str] = None
    parent: Optional[str] = None
    created_at: Optional[str] = None
    meta: Mapping[str, Any] = field(default_factory=dict, repr=False)


@dataclass(frozen=True)
class TextHit:
    """`rank` orders hits of one search (higher is better); it is not
    comparable across adapters. `matched_terms` counts the distinct query
    terms the chunk holds, computed by core.search.terms.matched_terms."""
    chunk: StoredChunk
    rank: float
    matched_terms: int


@dataclass(frozen=True)
class VectorRow:
    key: str
    n: int
    vector: Sequence[float] = field(repr=False)
    version: int = 0
    text: Optional[str] = field(default=None, repr=False)
    scope: Optional[str] = None
    parent: Optional[str] = None
    created_at: Optional[str] = None
    meta: Mapping[str, Any] = field(default_factory=dict, repr=False)
    # The same in every row of an item, and in those of no other version or text of it (core.pipeline.ids.made_from).
    made_from: str = ""


@dataclass(frozen=True)
class VectorHit:
    ref: ChunkRef
    cosine: float
    scope: Optional[str] = None
    parent: Optional[str] = None
    meta: Mapping[str, Any] = field(default_factory=dict, repr=False)


@dataclass(frozen=True)
class CollectionInfo:
    kind: str
    model: str
    dims: int
    revision: Optional[str] = None
    chunk_params: Mapping[str, Any] = field(default_factory=dict)


@dataclass
class Hit:
    """A chunk found by one or both legs. `cosine` is None for a keyword-only
    hit; `score` is the fused (rank-based) score and is not a similarity."""
    ref: ChunkRef
    text: str = field(default="", repr=False)
    scope: Optional[str] = None
    parent: Optional[str] = None
    created_at: Optional[str] = None
    meta: Mapping[str, Any] = field(default_factory=dict, repr=False)
    cosine: Optional[float] = None
    matched_terms: int = 0
    keyword_rank: Optional[int] = None
    vector_rank: Optional[int] = None
    score: float = 0.0

    @property
    def match(self) -> str:
        if self.keyword_rank is not None and self.vector_rank is not None:
            return MATCH_BOTH
        return MATCH_SEMANTIC if self.vector_rank is not None else MATCH_KEYWORD


@dataclass(frozen=True)
class Item:
    """A result as the apps show it: one per item (or per chunk, by the
    policy's granularity). `score` is the cosine of a semantic hit, None for a
    keyword-only one. `scope` is the one its record is in now, None where its
    kind has none."""
    partition: str
    kind: str
    key: str
    title: Optional[str] = field(default=None, repr=False)
    snippet: str = field(default="", repr=False)
    score: Optional[float] = None
    match: str = MATCH_KEYWORD
    created_at: Optional[str] = None
    meta: Mapping[str, Any] = field(default_factory=dict, repr=False)
    scope: Optional[str] = None


@dataclass(frozen=True)
class SearchResult:
    """`part_failed`: a vendor or the vector store failed for some of what was
    searched, so something may be missing. With no `items` the caller treats
    that as an error, not as "nothing found". It is not set for a partition
    without a key, nor for items that wait to be embedded."""
    items: Sequence[Item]
    hits: Sequence[Hit]
    mode: str
    part_failed: bool = False


@dataclass(frozen=True)
class EmbedTarget:
    """What a partition embeds with, resolved by the host per call: the model
    id and, where the host holds it, the vendor key (None on the Mac, whose
    gateway adds it, and for local models).

    `older_stay`: the partition came to this model from one of another space
    and has not said that its older items are embedded again. Nothing queues
    them then; an item that is saved is embedded as always, one that the host
    only looks at again (`looked_at` of `ingest`) keeps the vectors it has."""
    model_id: str
    key: Optional[str] = None
    older_stay: bool = False

    def __repr__(self) -> str:
        return f"EmbedTarget(model_id={self.model_id!r}, key={'***' if self.key else None})"
