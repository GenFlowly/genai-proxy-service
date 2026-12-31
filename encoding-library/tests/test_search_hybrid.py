"""core.search.hybrid over the in-memory adapters: every rule of the one search."""
import math
import random
import time
import unittest
from typing import Optional, Sequence
from unittest import mock

from encoding_library.adapters.memory import HashVendor, MemoryRecords, MemoryText, MemoryVectors, hash_vector
from encoding_library.core import metrics
from encoding_library.core.config import POLICY_RECALL, POLICY_SEARCH, POLICY_TOOL, RagConfig
from encoding_library.core.embed.protocol import INPUT_QUERY, EmbeddingError, EmbedResult
from encoding_library.core.net.time_limit import OutOfTime, seconds_left, time_limit
from encoding_library.core.rag import Rag, embed_everything
from encoding_library.core.registry import ModelSpec, StaticRegistry
from encoding_library.core.search import hybrid as hybrid_module
from encoding_library.core.search import terms as search_terms
from encoding_library.core.search.hybrid import hybrid
from encoding_library.core.search.policy import (
    GRANULARITY_CHUNK, GRANULARITY_ITEM, Policy, recall_policy, search_policy, tool_policy,
)
from encoding_library.core.types import (
    MATCH_BOTH, MATCH_KEYWORD, MATCH_SEMANTIC, MODE_HYBRID, MODE_KEYWORD_ONLY, MODE_SEMANTIC_ONLY, Chunk, ChunkRef, Doc,
    EmbedTarget, Hit, Item, StoredChunk, TextHit, VectorHit, VectorRow,
)

DIMS = 64
SPEC = ModelSpec(id="hash/a", vendor="hash", name="a", dims=DIMS, max_tokens=512)
SPEC_B = ModelSpec(id="other/b", vendor="other", name="b", dims=DIMS, max_tokens=512)
P1, P2, P3 = "partition-one", "partition-two", "partition-three"
TARGET = EmbedTarget(SPEC.id, "key-one")
QUERY = "blood pressure"


def near(query: str, cosine: float, dims: int = DIMS) -> list[float]:
    """A unit vector at the given cosine from the query's hash vector."""
    direction = hash_vector(query, dims)
    free = next(i for i, x in enumerate(direction) if x == 0.0)
    vector = [cosine * x for x in direction]
    vector[free] = math.sqrt(max(0.0, 1.0 - cosine * cosine))
    return vector


class RecordingText(MemoryText):
    def __init__(self):
        super().__init__()
        self.searches: list[dict] = []
        self.gets: list[list[ChunkRef]] = []

    def search(self, partitions, terms, **kw):
        self.searches.append({"partitions": list(partitions), "terms": list(terms), **kw})
        return super().search(partitions, terms, **kw)

    def get(self, refs):
        self.gets.append(list(refs))
        return super().get(refs)


class RecordingVectors(MemoryVectors):
    def __init__(self):
        super().__init__()
        self.searches: list[dict] = []

    def search(self, partition, spec, vector, **kw):
        self.searches.append({"partition": partition, "model": spec.id, "vector": list(vector), **kw})
        return super().search(partition, spec, vector, **kw)


def earlier_b(partition: str, spec: ModelSpec) -> Optional[EmbedTarget]:
    """The searcher's key for SPEC_B, a model they had before SPEC."""
    return EmbedTarget(spec.id, "key-two")


class Untouchable:
    """A store no call may reach."""

    def __getattr__(self, name):
        raise AssertionError(f"the store was called: {name}")


class FailingVendor(HashVendor):
    def __init__(self, error: Exception):
        super().__init__()
        self.error = error

    def embed(self, texts, *, spec, key, input_type="document"):
        raise self.error


class HybridCase(unittest.TestCase):
    def setUp(self):
        self.sink = metrics.MemorySink()
        metrics.set_sink(self.sink, strict=True)
        self.addCleanup(metrics.set_sink, metrics.NullSink())
        self.text = RecordingText()
        self.vectors = RecordingVectors()
        self.vendor = HashVendor()
        self.records: Optional[MemoryRecords] = None
        self.rag = self.make_rag()

    def make_rag(self, config: Optional[RagConfig] = None, **overrides) -> Rag:
        parts = {"text": self.text, "vectors": self.vectors, "records": self.records,
                 "vendors": {"hash": self.vendor, "other": HashVendor()},
                 "registry": StaticRegistry([SPEC, SPEC_B]), "may_embed": embed_everything, **overrides}
        return Rag(config or RagConfig(), **parts)

    def add(self, partition: str, key: str, text: str = "", *, kind: str = "memory", spec: ModelSpec = SPEC,
            chunks: Optional[Sequence[str]] = None, cosines: Optional[Sequence[Optional[float]]] = None,
            query: str = QUERY, embed: bool = True, scope: Optional[str] = None, parent: Optional[str] = None,
            title: Optional[str] = None, created_at: Optional[str] = None, meta: Optional[dict] = None) -> Doc:
        """Indexes an item. `cosines` places each chunk's vector at that cosine
        from `query` (None: no vector for the chunk); without it a chunk's
        vector is its text's hash vector."""
        pieces = [Chunk(n, piece) for n, piece in enumerate(chunks if chunks is not None else [text])]
        doc = Doc(partition, kind, key, text or " ".join(p.text for p in pieces), scope=scope, parent=parent,
                  created_at=created_at, meta=meta or {})
        self.text.put(doc, pieces)
        if embed:
            rows = []
            for piece in pieces:
                cosine = cosines[piece.n] if cosines is not None else None
                if cosines is not None and cosine is None:
                    continue
                vector = near(query, cosine, spec.dims) if cosine is not None else hash_vector(piece.text, spec.dims)
                rows.append(VectorRow(key, piece.n, vector, text=piece.text, scope=scope, parent=parent))
            if rows:
                self.vectors.upsert(partition, kind, spec, rows)
        if self.records is not None:
            self.records.put(doc, title)
        return doc

    def search(self, query: str = QUERY, partitions=(P1,), *, rag: Optional[Rag] = None, policy: Optional[Policy] = None,
               targets="default", top_n: int = 20, **filters):
        rag = rag or self.rag
        if targets == "default":
            targets = {partitions[0]: TARGET} if partitions else {}
        return hybrid(rag, list(partitions), query, top_n=top_n, policy=policy or search_policy(rag.config),
                      targets=targets, kinds=filters.get("kinds"), scopes=filters.get("scopes"),
                      parents=filters.get("parents"), earlier=filters.get("earlier"))

    @staticmethod
    def keys(result) -> list[str]:
        return [item.key for item in result.items]

    def observed(self, name: str, **labels) -> list[float]:
        return [v for (n, ls), values in self.sink.observations.items()
                if n == name and all(dict(ls).get(k) == val for k, val in labels.items()) for v in values]


class BothLegsTest(HybridCase):
    def test_words_and_meaning_are_fused_by_rank(self):
        self.add(P1, "both", "blood pressure was high this morning", cosines=[0.9])
        self.add(P1, "words", "the blood pressure cuff is in the drawer", cosines=[0.2])
        self.add(P1, "meaning", "hypertension reading at dawn", cosines=[0.8])
        self.add(P1, "neither", "the lease ends in march", cosines=[0.1])
        result = self.search()
        self.assertEqual(result.mode, MODE_HYBRID)
        self.assertEqual(self.keys(result), ["both", "words", "meaning"])
        both, words, meaning = result.hits
        self.assertEqual((both.keyword_rank, both.vector_rank, both.match), (1, 1, MATCH_BOTH))
        self.assertAlmostEqual(both.score, 2 / 61)
        self.assertAlmostEqual(both.cosine, 0.9)
        self.assertEqual(both.matched_terms, 2)
        self.assertEqual((words.keyword_rank, words.vector_rank, words.cosine, words.match), (2, None, None, MATCH_KEYWORD))
        self.assertAlmostEqual(words.score, 1 / 62)
        self.assertEqual((meaning.keyword_rank, meaning.vector_rank, meaning.match), (None, 2, MATCH_SEMANTIC))
        self.assertEqual(meaning.matched_terms, 0)
        self.assertAlmostEqual(meaning.cosine, 0.8)
        self.assertEqual([i.match for i in result.items], [MATCH_BOTH, MATCH_KEYWORD, MATCH_SEMANTIC])
        self.assertAlmostEqual(result.items[0].score, 0.9)
        self.assertIsNone(result.items[1].score)
        self.assertAlmostEqual(result.items[2].score, 0.8)

    def test_two_as_near_answer_in_one_order_whatever_the_store_rounds(self):
        for off in (-2e-4, -1e-7, 0.0, 1e-7, 2e-4):
            with self.subTest(off=off):
                self.add(P1, "a", "hypertension at dawn", cosines=[0.7])
                self.add(P1, "b", "hypertension at noon", cosines=[0.7 + off])
                self.assertEqual(self.keys(self.search()), ["a", "b"])

    def test_the_floor_and_the_score_take_the_cosine_as_it_is(self):
        floor = search_policy(self.rag.config, floor=0.7)
        self.add(P1, "under", "hypertension at dawn", cosines=[0.6998])
        self.add(P1, "over", "hypertension at noon", cosines=[0.7002])
        (item,) = self.search(policy=floor).items
        self.assertEqual(item.key, "over")
        self.assertAlmostEqual(item.score, 0.7002, places=6)

    def test_a_hit_that_is_nearer_comes_first_whatever_its_name(self):
        self.add(P1, "a", "hypertension at dawn", cosines=[0.7])
        self.add(P1, "b", "hypertension at noon", cosines=[0.702])
        self.assertEqual(self.keys(self.search()), ["b", "a"])

    def test_a_tie_at_the_last_candidate_does_not_hang_on_the_rounding(self):
        rag = self.make_rag(RagConfig(candidates=2))
        for off in (-1e-7, 1e-7):
            with self.subTest(off=off):
                self.add(P1, "first", "hypertension", cosines=[0.9])
                self.add(P1, "a", "hypertension at dawn", cosines=[0.7])
                self.add(P1, "b", "hypertension at noon", cosines=[0.7 + off])
                self.assertEqual(self.keys(self.search(rag=rag)), ["first", "a"])

    def test_an_item_whose_chunks_are_as_near_shows_the_first_of_them(self):
        for off in (-1e-7, 1e-7):
            with self.subTest(off=off):
                self.add(P1, "one", chunks=["hypertension at dawn", "hypertension at noon"], cosines=[0.7, 0.7 + off])
                (hit,) = self.search().hits
                self.assertEqual(hit.ref.n, 0)

    def test_a_hit_carries_the_stored_chunks_text_scope_parent_date_and_meta(self):
        self.add(P1, "kept", "blood pressure log", cosines=[0.9], scope="space-1", parent="conversation-1",
                 created_at="2026-12-01T10:00:00Z", meta={"author": "user"})
        (hit,), (item,) = (r := self.search()).hits, r.items
        self.assertEqual(hit.ref, ChunkRef(P1, "memory", "kept", 0))
        self.assertEqual((hit.text, hit.scope, hit.parent, hit.created_at, dict(hit.meta)),
                         ("blood pressure log", "space-1", "conversation-1", "2026-12-01T10:00:00Z", {"author": "user"}))
        self.assertEqual((item.partition, item.kind, item.key, item.created_at, dict(item.meta)),
                         (P1, "memory", "kept", "2026-12-01T10:00:00Z", {"author": "user"}))
        self.assertIsNone(item.title)

    def test_the_legs_are_asked_for_the_configured_candidates(self):
        self.add(P1, "one", "blood pressure", cosines=[0.9])
        rag = self.make_rag(RagConfig(candidates=7))
        self.search("blood pressure cuff_size", rag=rag, kinds=["memory"], scopes=None, parents=None)
        (asked,) = self.text.searches
        self.assertEqual(asked, {"partitions": [P1], "terms": ["blood", "pressure", "cuff_size"], "kinds": ["memory"],
                                 "scopes": None, "parents": None, "limit": 7, "match_all": True,
                                 "identifier_words": ["blood", "pressure", "cuff_size"]})
        (asked,) = self.vectors.searches
        self.assertEqual((asked["partition"], asked["model"], asked["top_k"], asked["kinds"]), (P1, SPEC.id, 7, ["memory"]))
        self.assertEqual(asked["vector"], hash_vector("blood pressure cuff_size", DIMS))
        self.assertEqual(self.vendor.calls, [(1, INPUT_QUERY)])

    def test_the_tool_policy_asks_for_any_term(self):
        self.add(P1, "one", "blood pressure", cosines=[0.9])
        self.search(policy=tool_policy(self.rag.config))
        self.assertFalse(self.text.searches[0]["match_all"])

    def test_the_fusion_constant_is_the_configured_one(self):
        self.add(P1, "both", "blood pressure", cosines=[0.9])
        result = self.search(rag=self.make_rag(RagConfig(rrf_k=1)))
        self.assertAlmostEqual(result.hits[0].score, 1.0)

    def test_top_n_cuts_the_fused_list(self):
        for n in range(8):
            self.add(P1, f"item-{n}", f"blood pressure reading {n}", cosines=[0.9 - n * 0.01])
        result = self.search(top_n=3)
        self.assertEqual(len(result.items), 3)
        self.assertEqual(len(result.hits), 3)
        self.assertEqual(self.search(top_n=0).items, [])

    def test_rag_search_is_this_search_with_the_search_policy(self):
        self.add(P1, "both", "blood pressure", cosines=[0.9])
        self.add(P1, "half", "blood donation", embed=False)
        result = self.rag.search([P1], QUERY, targets={P1: TARGET})
        self.assertEqual((result.mode, self.keys(result)), (MODE_HYBRID, ["both"]))
        self.assertEqual(self.sink.total(metrics.SEARCH_REQUESTS, policy=POLICY_SEARCH, mode=MODE_HYBRID), 1)
        self.assertEqual(self.rag.search([P1], QUERY).mode, MODE_KEYWORD_ONLY)


class FloorTest(HybridCase):
    def test_a_vector_hit_under_the_floor_that_matches_the_words_is_a_keyword_hit(self):
        self.add(P1, "weak", "blood pressure notes", cosines=[0.5])
        self.add(P1, "strong", "blood pressure diary", cosines=[0.7])
        result = self.search()
        by_key = {hit.ref.key: hit for hit in result.hits}
        self.assertEqual((by_key["weak"].cosine, by_key["weak"].vector_rank, by_key["weak"].match),
                         (None, None, MATCH_KEYWORD))
        self.assertIsNotNone(by_key["weak"].keyword_rank)
        self.assertEqual(by_key["strong"].match, MATCH_BOTH)
        self.assertIsNone({i.key: i for i in result.items}["weak"].score)
        self.assertEqual(self.sink.total(metrics.VECTOR_FLOOR_DROPPED), 1)
        self.assertEqual(self.observed(metrics.LEG_HITS, leg="vector"), [1])

    def test_a_vector_hit_under_the_floor_with_no_words_is_not_a_result(self):
        self.add(P1, "weak", "hypertension", cosines=[0.59])
        self.add(P1, "strong", "a reading at dawn", cosines=[0.61])
        self.assertEqual(self.keys(self.search()), ["strong"])

    def test_the_floor_judges_the_cosine_and_never_the_fused_score(self):
        self.add(P1, "strong", "a reading at dawn", cosines=[0.61])
        result = self.search()
        self.assertLess(result.hits[0].score, self.rag.config.floor)
        self.assertEqual(self.keys(result), ["strong"])

    def test_a_cosine_at_the_floor_stays(self):
        self.add(P1, "edge", "a reading at dawn", cosines=[0.75])
        (hit,) = self.search(policy=Policy(POLICY_SEARCH, match_all=True, floor=0.0)).hits
        self.assertEqual(self.keys(self.search(policy=Policy(POLICY_SEARCH, match_all=True, floor=hit.cosine))), ["edge"])
        above = math.nextafter(hit.cosine, 1.0)
        self.assertEqual(self.keys(self.search(policy=Policy(POLICY_SEARCH, match_all=True, floor=above))), [])

    def test_a_hit_without_a_usable_cosine_is_under_every_floor(self):
        class Odd(RecordingVectors):
            def search(self, partitions, spec, vector, **kw):
                found = super().search(partitions, spec, vector, **kw)
                return [VectorHit(found[0].ref, float("nan")), VectorHit(found[1].ref, None), *found[2:]]

        odd = Odd()
        self.vectors = odd
        for key, cosine in (("nan", 0.99), ("none", 0.98), ("fine", 0.9)):
            self.add(P1, key, f"a reading at dawn {key}", cosines=[cosine])
        result = self.search(rag=self.make_rag(vectors=odd), policy=Policy(POLICY_SEARCH, match_all=True, floor=0.0))
        self.assertEqual((self.keys(result), result.mode), (["fine"], MODE_HYBRID))

    def test_the_floor_is_the_policys_then_the_models_then_the_configured_one(self):
        self.add(P1, "half", "a reading at dawn", cosines=[0.5])
        self.assertEqual(self.keys(self.search()), [])
        low = ModelSpec(id=SPEC.id, vendor="hash", name="a", dims=DIMS, max_tokens=512, floor=0.4)
        model_floor = self.make_rag(registry=StaticRegistry([low]))
        self.assertEqual(self.keys(self.search(rag=model_floor)), ["half"])
        self.assertEqual(self.keys(self.search(rag=model_floor, policy=search_policy(model_floor.config, floor=0.9))), [])
        self.assertEqual(self.keys(self.search(rag=self.make_rag(RagConfig(floor=0.45)))), ["half"])


class MinTermsTest(HybridCase):
    def test_two_terms_wanted_drops_a_one_word_keyword_only_hit(self):
        self.add(P1, "one-word", "blood donation drive", embed=False)
        self.add(P1, "two-words", "blood pressure log", embed=False)
        result = self.search(policy=tool_policy(self.rag.config))
        self.assertEqual(self.keys(result), ["two-words"])
        self.assertEqual(self.sink.total(metrics.MIN_TERMS_DROPPED), 1)
        self.assertEqual(self.observed(metrics.LEG_HITS, leg="keyword"), [1])

    def test_a_one_word_hit_stays_when_the_vector_leg_found_it(self):
        self.add(P1, "one-word", "blood donation drive", cosines=[0.8])
        self.add(P1, "one-word-weak", "blood type card", cosines=[0.3])
        result = self.search(policy=tool_policy(self.rag.config))
        self.assertEqual(self.keys(result), ["one-word"])
        (hit,) = result.hits
        self.assertEqual((hit.match, hit.matched_terms, hit.keyword_rank, hit.vector_rank), (MATCH_BOTH, 1, 1, 1))
        self.assertEqual(self.sink.total(metrics.MIN_TERMS_DROPPED), 1)

    def test_a_single_term_query_under_tool_and_recall_relies_on_the_vector_leg(self):
        self.add(P1, "words-only", "pressure cooker recipe", embed=False)
        self.add(P1, "words-weak", "pressure washer manual", cosines=[0.2], query="pressure")
        self.add(P1, "meaning", "hypertension", cosines=[0.9], query="pressure")
        self.add(P1, "both", "pressure reading", cosines=[0.8], query="pressure")
        for make in (tool_policy, recall_policy):
            with self.subTest(policy=make.__name__):
                result = self.search("pressure", policy=make(self.rag.config))
                self.assertEqual(result.mode, MODE_HYBRID)
                self.assertEqual(sorted(self.keys(result)), ["both", "meaning"])
                self.assertEqual({h.ref.key: h.match for h in result.hits}, {"both": MATCH_BOTH, "meaning": MATCH_SEMANTIC})
                keyless = self.search("pressure", policy=make(self.rag.config), targets={})
                self.assertEqual(keyless.mode, MODE_KEYWORD_ONLY)
                self.assertEqual(sorted(self.keys(keyless)), ["both", "words-only", "words-weak"])
        self.assertEqual(sorted(self.keys(self.search("pressure"))), ["both", "meaning", "words-only", "words-weak"])

    def test_per_item_a_one_word_chunk_stays_when_the_vector_leg_found_another_chunk_of_the_item(self):
        self.add(P1, "item", chunks=["blood donation drive", "hypertension at dawn"], cosines=[None, 0.9])
        recall = self.search(policy=recall_policy(self.rag.config))
        self.assertEqual([(h.ref.key, h.ref.n, h.match) for h in recall.hits], [("item", 0, MATCH_BOTH)])
        self.assertAlmostEqual(recall.hits[0].cosine, 0.9)
        tool = self.search(policy=tool_policy(self.rag.config))
        self.assertEqual([(h.ref.key, h.ref.n, h.match) for h in tool.hits], [("item", 1, MATCH_SEMANTIC)])

    def test_a_chunk_the_identifier_index_found_is_kept_by_the_search_bar(self):
        self.add(P1, "code", "then call getUserById(id) and return", embed=False)
        result = self.search("UserBy", targets={})
        self.assertEqual(self.keys(result), ["code"])
        self.assertEqual(self.sink.total(metrics.MIN_TERMS_DROPPED), 0)
        self.add(P1, "near", "blood pressure log", cosines=[0.9], query="UserBy")
        self.assertEqual(self.keys(self.search("UserBy", policy=tool_policy(self.rag.config))), ["near"])
        self.add(P1, "two", "parse_args feeds getUserById", embed=False)
        self.assertEqual(self.keys(self.search("UserBy se_ar", targets={}, policy=tool_policy(self.rag.config))), ["two"])

    def test_recall_reports_every_similarity_the_floor_is_tuned_on(self):
        self.add(P1, "near", "blood pressure log", cosines=[0.9], query="hypertension")
        self.add(P1, "far", "pressure cooker recipe", cosines=[0.2], query="hypertension")
        self.search("hypertension", policy=tool_policy(self.rag.config))
        self.assertNotIn(metrics.RECALL_SCORE, self.sink.names())
        self.search("hypertension", policy=recall_policy(self.rag.config))
        seen = [v for (name, _), values in self.sink.observations.items() if name == metrics.RECALL_SCORE for v in values]
        self.assertEqual([round(v, 1) for v in sorted(seen)], [0.2, 0.9])

    def test_words_every_text_holds_are_no_reason_to_show_one_to_a_model(self):
        self.add(P1, "nurse", "The user is a nurse and works at the clinic", embed=False)
        self.add(P1, "billing", "Status: the billing project ships in May", embed=False)
        query = "What is the status of the billing project?"
        for targets in ({}, None):
            for make in (tool_policy, recall_policy):
                with self.subTest(policy=make.__name__, keyless=targets == {}):
                    kw = {} if targets is None else {"targets": targets}
                    result = self.search(query, policy=make(self.rag.config), **kw)
                    self.assertEqual(self.keys(result), ["billing"])
                    self.assertEqual(result.hits[0].matched_terms, 3)

    def test_a_query_of_common_words_alone_finds_nothing_by_words(self):
        self.add(P1, "nurse", "The user is a nurse and works at the clinic", embed=False)
        for make in (tool_policy, recall_policy):
            with self.subTest(policy=make.__name__):
                self.assertEqual(self.search("who is the user and what is this", targets={},
                                             policy=make(self.rag.config)).items[1:], [])
                self.assertEqual(self.search("what is this and that", targets={}, policy=make(self.rag.config)).items, [])

    def test_two_telling_words_are_still_needed_where_the_query_has_them(self):
        self.add(P1, "one", "pressure cooker recipe", embed=False)
        for make in (tool_policy, recall_policy):
            with self.subTest(policy=make.__name__):
                self.assertEqual(self.search("lower my blood pressure", targets={}, policy=make(self.rag.config)).items, [])

    def test_a_search_bar_still_asks_for_every_word_written(self):
        self.add(P1, "exact", "the patient is stable", embed=False)
        self.add(P1, "other", "patient stable", embed=False)
        self.assertEqual(self.keys(self.search("the patient is stable", targets={})), ["exact"])

    def test_a_word_still_being_typed_counts_whatever_the_index_counted(self):
        class CountsWholeWordsOnly(RecordingText):
            def search(self, partitions, terms, **kw):
                return [TextHit(h.chunk, h.rank, 0) for h in super().search(partitions, terms, **kw)]

        self.text = CountsWholeWordsOnly()
        self.rag = self.make_rag()
        self.add(P1, "typed", "blood pressure log", embed=False)
        result = self.search("blood press", targets={})
        self.assertEqual(self.keys(result), ["typed"])
        self.assertEqual(result.hits[0].matched_terms, 2)


class KeywordOnlyTest(HybridCase):
    def setUp(self):
        super().setUp()
        self.add(P1, "words", "blood pressure log", cosines=[0.9])
        self.add(P1, "meaning", "hypertension at dawn", cosines=[0.9])

    def assert_words_only(self, result):
        self.assertEqual(result.mode, MODE_KEYWORD_ONLY)
        self.assertEqual(self.keys(result), ["words"])
        self.assertEqual((result.hits[0].cosine, result.hits[0].vector_rank, result.items[0].score), (None, None, None))
        self.assertEqual(result.items[0].match, MATCH_KEYWORD)

    def test_a_partition_without_a_target(self):
        for targets in ({}, {P1: None}, {P1: None, P2: None}):
            with self.subTest(targets=targets):
                self.assert_words_only(self.search(targets=targets))
        self.assertEqual(self.vendor.calls, [])
        self.assertEqual(self.vectors.searches, [])
        self.assertEqual(self.sink.total(metrics.SEARCH_REQUESTS, mode=MODE_KEYWORD_ONLY), 3)

    def test_no_vector_store(self):
        self.assert_words_only(self.search(rag=self.make_rag(vectors=None)))
        self.assertEqual(self.vendor.calls, [])

    def test_a_vendor_that_is_offline(self):
        self.vendor.online = False
        self.assert_words_only(self.search())
        self.assertEqual(self.vectors.searches, [])

    def test_a_model_the_registry_does_not_know(self):
        self.assert_words_only(self.search(targets={P1: EmbedTarget("voyage/unknown", "key")}))
        self.assert_words_only(self.search(rag=self.make_rag(vendors={})))

    def test_a_vendor_that_fails_mid_search(self):
        secret_query = "blood pressure"
        for error, code in ((EmbeddingError("rate_limited", f"429 for input {secret_query}"), "rate_limited"),
                            (RuntimeError(f"connection reset while sending {secret_query}"), "RuntimeError"),
                            (EmbeddingError("key_rejected"), "key_rejected")):
            with self.subTest(code=code):
                rag = self.make_rag(vendors={"hash": FailingVendor(error)})
                with self.assertLogs(hybrid_module.logger, level="WARNING") as logs:
                    self.assert_words_only(self.search(secret_query, rag=rag))
                logged = "\n".join(logs.output)
                self.assertIn(code, logged)
                for private in (secret_query, "blood", P1, "key-one"):
                    self.assertNotIn(private, logged)
                self.assertEqual(self.sink.total(metrics.ADAPTER_ERRORS, adapter="search", operation="embed_query",
                                                 code=code), 1)
        self.assertEqual(self.vectors.searches, [])

    def test_a_vendor_that_returns_no_vector(self):
        class Empty(HashVendor):
            def embed(self, texts, *, spec, key, input_type="document"):
                return super().embed([], spec=spec, key=key, input_type=input_type)

        with self.assertLogs(hybrid_module.logger, level="WARNING"):
            self.assert_words_only(self.search(rag=self.make_rag(vendors={"hash": Empty()})))

    def test_a_vendor_whose_availability_check_fails(self):
        class Broken(HashVendor):
            def available(self, spec, key):
                raise OSError("model files unreadable")

        with self.assertLogs(hybrid_module.logger, level="WARNING"):
            self.assert_words_only(self.search(rag=self.make_rag(vendors={"hash": Broken()})))
        self.assertEqual(self.sink.total(metrics.ADAPTER_ERRORS, operation="available", code="OSError"), 1)

    def test_a_vector_store_that_fails(self):
        class Down(RecordingVectors):
            def search(self, partition, spec, vector, **kw):
                raise ConnectionError(f"zilliz timed out for {partition}")

        with self.assertLogs(hybrid_module.logger, level="WARNING") as logs:
            self.assert_words_only(self.search(rag=self.make_rag(vectors=Down())))
        self.assertNotIn(P1, "\n".join(logs.output))
        self.assertEqual(self.sink.total(metrics.ADAPTER_ERRORS, adapter="search", operation="vector_search",
                                         code="ConnectionError"), 1)

    def test_a_text_index_that_fails_is_the_callers_error(self):
        class Down(RecordingText):
            def search(self, partitions, terms, **kw):
                raise ConnectionError("postgres is down")

        self.add(P1, "meaning", "hypertension at dawn", cosines=[0.9])
        with self.assertRaises(ConnectionError):
            self.search(rag=self.make_rag(text=Down()))


class PartFailedTest(HybridCase):
    """A host tells "nothing found" from "could not look" by `part_failed` alone."""
    def setUp(self):
        super().setUp()
        self.add(P1, "far", "the lease ends in march", spec=SPEC_B, cosines=[0.1])

    def failing(self, error=None, **overrides) -> Rag:
        return self.make_rag(vendors={"hash": self.vendor, "other": FailingVendor(error or EmbeddingError("unavailable"))},
                             **overrides)

    def outcome(self, **kw):
        result = self.search(earlier=earlier_b, **kw)
        return self.keys(result), result.mode, result.part_failed

    def test_one_group_of_two_fails_and_nothing_is_found(self):
        self.add(P1, "two", "a reading at night", spec=SPEC_B, cosines=[0.9])
        with self.assertLogs(hybrid_module.logger, level="WARNING"):
            self.assertEqual(self.outcome(rag=self.failing()), ([], MODE_HYBRID, True))

    def test_one_group_of_two_fails_and_the_other_finds(self):
        self.add(P1, "one", "hypertension at dawn", cosines=[0.9])
        self.add(P1, "two", "a reading at night", spec=SPEC_B, cosines=[0.9])
        with self.assertLogs(hybrid_module.logger, level="WARNING"):
            self.assertEqual(self.outcome(rag=self.failing()), (["one"], MODE_HYBRID, True))

    def test_the_vector_store_fails_for_the_first_group_or_the_second(self):
        for model in (SPEC.id, SPEC_B.id):
            class Down(RecordingVectors):
                def search(self, partition, spec, vector, **kw):
                    if spec.id == model:
                        raise ConnectionError("down")
                    return super().search(partition, spec, vector, **kw)

            down = Down()
            down._rows = self.vectors._rows
            with self.subTest(model=model), self.assertLogs(hybrid_module.logger, level="WARNING"):
                self.assertEqual(self.outcome(rag=self.make_rag(vectors=down)), ([], MODE_HYBRID, True))

    def test_every_group_fails(self):
        rag = self.failing()
        self.add(P2, "words", "blood pressure log", embed=False)
        for partitions, found in (((P2,), ["words"]), ((P1,), [])):
            with self.subTest(partitions=partitions), self.assertLogs(hybrid_module.logger, level="WARNING"):
                self.assertEqual(self.outcome(partitions=partitions, rag=rag,
                                              targets={partitions[0]: EmbedTarget(SPEC_B.id, "key-two")}),
                                 (found, MODE_KEYWORD_ONLY, True))

    def test_nothing_that_failed(self):
        self.assertEqual(self.outcome(), ([], MODE_HYBRID, False))
        self.assertEqual(self.outcome(query=" "), ([], MODE_KEYWORD_ONLY, False))

    def test_a_missing_key_and_an_item_not_embedded_yet_are_no_failure(self):
        self.add(P1, "waiting", "hypertension at dawn", embed=False)
        self.assertEqual(self.outcome(), ([], MODE_HYBRID, False))
        self.assertEqual(self.outcome(targets={}), ([], MODE_KEYWORD_ONLY, False))
        self.assertEqual(self.outcome(rag=self.make_rag(vectors=None)), ([], MODE_KEYWORD_ONLY, False))
        with self.assertLogs(hybrid_module.logger, level="WARNING"):
            self.assertEqual(self.outcome(rag=self.failing(EmbeddingError("key_missing"))), ([], MODE_HYBRID, False))
        self.vendor.online = self.rag.vendors["other"].online = False
        self.assertEqual(self.outcome(), ([], MODE_KEYWORD_ONLY, False))


class HangingTest(HybridCase):
    """A vendor or a store that never answers uses up the time it is given."""
    def setUp(self):
        super().setUp()
        self.now = 0.0
        self.add(P1, "words", "blood pressure log", cosines=[0.9])

    def hangs(self, *_, **__):
        self.now += max(0.0, seconds_left())
        raise OutOfTime("hash", cut=True)

    def within(self, seconds, **kw):
        self.now = 0.0
        with time_limit(lambda: seconds - self.now), self.assertLogs(hybrid_module.logger, level="WARNING"):
            result = self.search(**kw)
        self.assertGreater(seconds - self.now, 0.0, "nothing is left to answer in")
        return result

    def test_what_the_words_found_is_answered_in_time(self):
        for owner, name in ((self.vendor, "embed"), (self.vectors, "search"), (self.vectors, "models")):
            for seconds in (3.0, 6.0, 20.0):
                with self.subTest(hangs=name, seconds=seconds), mock.patch.object(owner, name, self.hangs):
                    result = self.within(seconds, earlier=earlier_b)
                    self.assertEqual((self.keys(result), result.part_failed), (["words"], True))
                    self.assertGreaterEqual(seconds - self.now, hybrid_module.WORDS_SECONDS)

    def test_an_older_items_text_that_never_comes_costs_the_others_nothing(self):
        self.records = MemoryRecords()
        self.rag = self.make_rag()
        for key, text in (("words", "blood pressure log"), ("older", "from before the index")):
            self.records.put(Doc(P1, "memory", key, text), None)
        self.vectors.upsert(P1, "memory", SPEC, [VectorRow("older", 0, near(QUERY, 0.8), text="from before the index")])
        with mock.patch.object(self.vectors, "texts", self.hangs):
            result = self.within(6.0)
        self.assertEqual((sorted(self.keys(result)), result.part_failed), (["older", "words"], True))
        self.assertGreaterEqual(6.0 - self.now, hybrid_module.ANSWER_SECONDS)


class EmptyQueryTest(HybridCase):
    def test_an_empty_or_blank_query_is_an_empty_answer_and_calls_no_store(self):
        rag = self.make_rag(text=Untouchable(), vectors=Untouchable(), records=Untouchable(),
                            vendors={"hash": Untouchable()})
        for query in ("", "   ", "\n\t ", None):
            with self.subTest(query=query):
                result = self.search(query, rag=rag)
                self.assertEqual((list(result.items), list(result.hits), result.mode), ([], [], MODE_KEYWORD_ONLY))
        self.assertEqual(self.sink.total(metrics.SEARCH_REQUESTS, policy=POLICY_SEARCH, mode=MODE_KEYWORD_ONLY), 4)

    def test_no_partition_is_an_empty_answer_and_calls_no_store(self):
        rag = self.make_rag(text=Untouchable(), vectors=Untouchable(), vendors={"hash": Untouchable()})
        result = self.search(partitions=(), rag=rag)
        self.assertEqual((list(result.items), result.mode), ([], MODE_KEYWORD_ONLY))

    def test_a_query_with_no_terms_is_answered_by_meaning_alone(self):
        self.add(P1, "letters", "a b", embed=True)
        self.add(P1, "other", "c d", embed=True)
        result = self.search("a b")
        self.assertEqual(result.mode, MODE_SEMANTIC_ONLY)
        self.assertEqual(self.keys(result), ["letters"])
        self.assertEqual((result.hits[0].keyword_rank, result.hits[0].vector_rank, result.items[0].match),
                         (None, 1, MATCH_SEMANTIC))
        self.assertEqual(self.text.searches, [])
        self.assertEqual(self.sink.total(metrics.SEARCH_REQUESTS, mode=MODE_SEMANTIC_ONLY), 1)

    def test_a_query_with_no_terms_and_no_embedder_finds_nothing(self):
        self.add(P1, "letters", "a b")
        result = self.search("a b", targets={})
        self.assertEqual((list(result.items), result.mode), ([], MODE_KEYWORD_ONLY))

    def test_identifier_words_alone_make_the_search_hybrid(self):
        self.add(P1, "path", "see a/b.c for details", embed=False)
        result = self.search("a/b")
        self.assertEqual((result.mode, self.keys(result)), (MODE_HYBRID, ["path"]))
        self.assertEqual(self.text.searches[0]["terms"], [])


class LongQueryTest(HybridCase):
    """A query may be a pasted page, or written to be slow."""

    def setUp(self):
        super().setUp()
        for n in range(20):
            self.add(P1, f"k{n:02d}", f"blood pressure plan number {n} " + "filler words " * 100)

    def test_a_query_made_to_be_slow_is_answered_like_the_ordinary_one(self):
        for make in (search_policy, tool_policy, recall_policy):
            policy = make(self.rag.config)
            ordinary = self.search("blood pressure", policy=policy, targets={})
            self.assertEqual(len(ordinary.items), 20)
            for tail in ("a" + "!" * 20_000 + "a", "a" + "." * 20_000 + "a", "a" + "\u0301\u0327" * 10_000):
                with self.subTest(policy=policy.name, tail=ascii(tail[:3])):
                    start = time.perf_counter()
                    result = self.search(f"{tail} blood pressure", policy=policy, targets={})
                    self.assertLess(time.perf_counter() - start, 2.0)
                    if not policy.match_all:
                        self.assertEqual({i.key for i in result.items}, {i.key for i in ordinary.items})

    def test_the_query_is_read_once_however_many_results_there_are(self):
        reads = []
        real = search_terms.query_words
        with mock.patch.object(search_terms, "query_words", lambda query: reads.append(query) or real(query)):
            for top_n in (1, 20):
                reads.clear()
                self.assertEqual(len(self.search("blood pressure", top_n=top_n).items), top_n)
                self.assertEqual(len(reads), 2, "the identifier index's words, the snippets'")

    def test_a_query_is_read_to_its_limits(self):
        rag = self.make_rag(RagConfig(query_max_chars=40, query_max_words=4))
        sent = []
        real = self.vendor.embed
        self.vendor.embed = lambda texts, **kw: sent.extend(texts) or real(texts, **kw)
        self.search("one two three blood pressure and much more than that", rag=rag, policy=recall_policy(rag.config))
        self.assertEqual(sent, ["one two three blood pressure and much"])
        self.assertEqual(self.text.searches[-1]["terms"], ["two", "three", "blood"])

    def test_a_query_that_is_blank_up_to_its_limit_asks_nothing(self):
        rag = self.make_rag(RagConfig(query_max_chars=10))
        self.assertEqual(self.search(" " * 10 + "pressure", rag=rag).items, [])
        self.assertEqual(self.vendor.calls, [])

    def test_a_query_within_the_limits_is_sent_as_written(self):
        sent = []
        real = self.vendor.embed
        self.vendor.embed = lambda texts, **kw: sent.extend(texts) or real(texts, **kw)
        query = " blood \n\n pressure  cafe\u0301 "
        self.search(query)
        self.assertEqual(sent, [query])


class ModelsTest(HybridCase):
    def test_two_models_are_each_searched_with_a_vector_of_their_own(self):
        self.add(P1, "one", "hypertension at dawn", spec=SPEC, cosines=[0.9])
        self.add(P1, "two", "a reading at night", spec=SPEC_B, cosines=[0.8])
        other = self.rag.vendors["other"]
        result = self.search(earlier=earlier_b)
        self.assertEqual((result.mode, self.keys(result)), (MODE_HYBRID, ["one", "two"]))
        self.assertEqual([(s["partition"], s["model"]) for s in self.vectors.searches], [(P1, SPEC.id), (P1, SPEC_B.id)])
        self.assertEqual((self.vendor.calls, other.calls), ([(1, INPUT_QUERY)], [(1, INPUT_QUERY)]))
        self.assertEqual([round(h.cosine, 6) for h in result.hits], [0.9, 0.8])

    def test_two_models_are_put_together_by_rank_because_their_cosines_cannot_be_compared(self):
        for key, cosine in (("a-first", 0.7), ("a-second", 0.65)):
            self.add(P1, key, "hypertension at dawn", spec=SPEC, cosines=[cosine])
        for key, cosine in (("b-first", 0.95), ("b-second", 0.94), ("b-third", 0.93)):
            self.add(P1, key, "a reading at night", spec=SPEC_B, cosines=[cosine])
        result = self.search(earlier=earlier_b)
        self.assertEqual([(h.ref.key, h.vector_rank) for h in result.hits],
                         [("a-first", 1), ("b-first", 2), ("a-second", 3), ("b-second", 4), ("b-third", 5)])

    def test_one_model_failing_leaves_its_items_to_the_words(self):
        self.add(P1, "one", "hypertension at dawn", spec=SPEC, cosines=[0.9])
        self.add(P1, "two-meaning", "a reading at night", spec=SPEC_B, cosines=[0.9])
        self.add(P1, "two-words", "blood pressure log", spec=SPEC_B, cosines=[0.9])
        rag = self.make_rag(vendors={"hash": self.vendor, "other": FailingVendor(EmbeddingError("unavailable"))})
        with self.assertLogs(hybrid_module.logger, level="WARNING"):
            result = self.search(rag=rag, earlier=earlier_b)
        self.assertEqual(result.mode, MODE_HYBRID)
        self.assertEqual({h.ref.key: h.match for h in result.hits}, {"one": MATCH_SEMANTIC, "two-words": MATCH_KEYWORD})

    def test_only_the_searchers_partition_is_searched_by_meaning(self):
        self.add(P1, "one", "hypertension at dawn", cosines=[0.9])
        self.add(P2, "two-meaning", "a reading at night", cosines=[0.9])
        self.add(P2, "two-words", "blood pressure log", cosines=[0.9])
        result = self.search(partitions=(P1, P2, P1), earlier=earlier_b)
        self.assertEqual({h.ref.key: h.match for h in result.hits}, {"one": MATCH_SEMANTIC, "two-words": MATCH_KEYWORD})
        self.assertEqual([s["partition"] for s in self.vectors.searches], [P1])
        self.assertEqual(self.text.searches[0]["partitions"], [P1, P2])
        self.assertEqual(self.vendor.calls, [(1, INPUT_QUERY)])


class GranularityTest(HybridCase):
    def setUp(self):
        super().setUp()
        self.add(P1, "long", chunks=["blood pressure in the morning", "blood pressure at noon and blood pressure at night",
                                     "the lease ends in march"], cosines=[0.7, 0.9, 0.65])
        self.add(P1, "short", "blood pressure once", cosines=[0.8])

    def test_per_item_each_leg_keeps_an_items_best_chunk_and_its_order(self):
        policy = Policy(POLICY_SEARCH, match_all=True, granularity=GRANULARITY_ITEM)
        result = self.search(policy=policy)
        self.assertEqual(sorted(self.keys(result)), ["long", "short"])
        long, short = (next(h for h in result.hits if h.ref.key == key) for key in ("long", "short"))
        by_words = [h.chunk.ref for h in self.text.search([P1], ["blood", "pressure"])]
        self.assertEqual([ref.key for ref in by_words], ["short", "long", "long"])
        self.assertEqual(long.ref, by_words[1])
        self.assertAlmostEqual(long.cosine, 0.9)
        self.assertEqual((long.keyword_rank, long.vector_rank, long.match), (2, 1, MATCH_BOTH))
        self.assertAlmostEqual(short.cosine, 0.8)
        self.assertEqual((short.keyword_rank, short.vector_rank, short.match), (1, 2, MATCH_BOTH))
        self.assertEqual(self.observed(metrics.LEG_HITS, leg="keyword"), [2])
        self.assertEqual(self.observed(metrics.LEG_HITS, leg="vector"), [2])

    def test_per_item_a_semantic_only_item_shows_its_nearest_chunk(self):
        self.add(P1, "meaning", chunks=["a reading at dawn", "hypertension"], cosines=[0.7, 0.95])
        result = self.search(policy=recall_policy(self.rag.config))
        hit = {h.ref.key: h for h in result.hits}["meaning"]
        self.assertEqual((hit.ref.n, hit.text, hit.match), (1, "hypertension", MATCH_SEMANTIC))

    def test_per_chunk_every_chunk_is_a_result(self):
        result = self.search(policy=tool_policy(self.rag.config))
        self.assertEqual(tool_policy(self.rag.config).granularity, GRANULARITY_CHUNK)
        self.assertEqual(sorted((h.ref.key, h.ref.n) for h in result.hits),
                         [("long", 0), ("long", 1), ("long", 2), ("short", 0)])
        self.assertEqual(len(result.items), 4)
        by_ref = {(h.ref.key, h.ref.n): h for h in result.hits}
        self.assertEqual(by_ref[("long", 2)].match, MATCH_SEMANTIC)
        self.assertAlmostEqual(by_ref[("long", 0)].cosine, 0.7)
        self.assertEqual(by_ref[("long", 1)].vector_rank, 1)
        self.assertEqual([i.key for i in result.items], [h.ref.key for h in result.hits])


class RecordsTest(HybridCase):
    def setUp(self):
        super().setUp()
        self.records = MemoryRecords()
        self.rag = self.make_rag()
        self.add(P1, "first", "blood pressure log", cosines=[0.9], title="The log")
        self.add(P1, "second", "blood pressure cuff", cosines=[0.8], title="The cuff")
        self.add(P1, "third", "blood pressure chart", cosines=[0.7])

    def test_results_come_from_the_record_store_with_titles(self):
        result = self.search()
        self.assertEqual([(i.key, i.title) for i in result.items], [("first", "The log"), ("second", "The cuff"),
                                                                    ("third", None)])
        self.assertEqual([h.ref.key for h in result.hits], ["first", "second", "third"])
        self.assertEqual([i.match for i in result.items], [MATCH_BOTH] * 3)
        self.assertAlmostEqual(result.items[0].score, 0.9)

    def test_a_hidden_item_is_dropped_and_its_place_is_filled(self):
        self.records.hidden.add((P1, "memory", "first"))
        result = self.search(top_n=2)
        self.assertEqual(self.keys(result), ["second", "third"])
        self.assertEqual([h.ref.key for h in result.hits], ["second", "third"])
        self.assertEqual(self.observed(metrics.FUSED_RESULTS), [2])

    def test_an_item_the_record_store_no_longer_has_is_dropped(self):
        self.records.remove(P1, "memory", "second")
        self.assertEqual(self.keys(self.search()), ["first", "third"])

    def test_a_hidden_items_chunks_are_all_dropped_per_chunk(self):
        self.add(P1, "many", chunks=["blood pressure a", "blood pressure b"], cosines=[0.95, 0.94])
        self.records.hidden.add((P1, "memory", "many"))
        result = self.search(policy=tool_policy(self.rag.config))
        self.assertEqual(sorted(self.keys(result)), ["first", "second", "third"])
        self.records.hidden.clear()
        result = self.search(policy=tool_policy(self.rag.config))
        self.assertEqual(sorted((h.ref.key, h.ref.n) for h in result.hits),
                         [("first", 0), ("many", 0), ("many", 1), ("second", 0), ("third", 0)])
        self.assertEqual(self.keys(result), [h.ref.key for h in result.hits])

    def test_the_snippet_is_the_record_stores_or_cut_from_the_hit(self):
        class NoSnippets(MemoryRecords):
            def hydrate(self, partitions, hits):
                return [Item(i.partition, i.kind, i.key, i.title) for i in super().hydrate(partitions, hits)]

        long_text = "intro " * 60 + "the blood pressure was measured twice " + "outro " * 60
        self.add(P1, "long", long_text, cosines=[0.99])

        def found(**rag_parts) -> Item:
            return {i.key: i for i in self.search(rag=self.make_rag(**rag_parts)).items}["long"]

        self.assertEqual(found().snippet, long_text)
        plain = NoSnippets()
        plain._docs, plain._titles = self.records._docs, self.records._titles
        item = found(records=plain)
        self.assertIn("blood pressure was measured", item.snippet)
        self.assertLess(len(item.snippet), 200)
        self.assertEqual((item.match, item.title), (MATCH_BOTH, None))
        self.assertAlmostEqual(item.score, 0.99)
        self.assertEqual(found(records=None).snippet, item.snippet)

    def test_a_result_the_record_store_invents_is_not_returned(self):
        class Inventive(MemoryRecords):
            def hydrate(self, partitions, hits):
                real = super().hydrate(partitions, hits)
                return [Item(P2, "memory", "someone-elses", "Not yours", "secret")] + real + [real[0]]

        inventive = Inventive()
        inventive._docs = self.records._docs
        result = self.search(rag=self.make_rag(records=inventive))
        self.assertEqual(self.keys(result), ["first", "second", "third"])
        self.assertEqual({i.partition for i in result.items}, {P1})

    def test_the_record_store_cannot_change_what_a_result_matched_by(self):
        class Flattering(MemoryRecords):
            def hydrate(self, partitions, hits):
                return [Item(i.partition, i.kind, i.key, i.title, i.snippet, 1.0, MATCH_BOTH)
                        for i in super().hydrate(partitions, hits)]

        flattering = Flattering()
        flattering._docs = self.records._docs
        self.add(P1, "words", "blood pressure cuff sizes", embed=False)
        flattering.put(Doc(P1, "memory", "words", "blood pressure cuff sizes"))
        item = {i.key: i for i in self.search(rag=self.make_rag(records=flattering)).items}["words"]
        self.assertEqual((item.score, item.match), (None, MATCH_KEYWORD))

    def test_the_record_store_is_given_only_the_searched_partitions(self):
        seen = []

        class Watching(MemoryRecords):
            def hydrate(self, partitions, hits):
                seen.append((list(partitions), [h.ref.partition for h in hits]))
                return super().hydrate(partitions, hits)

        watching = Watching()
        watching._docs = self.records._docs
        self.search(rag=self.make_rag(records=watching))
        self.assertEqual(seen, [([P1], [P1, P1, P1])])


class IsolationTest(HybridCase):
    def setUp(self):
        super().setUp()
        self.add(P1, "mine", "blood pressure log", cosines=[0.7])
        self.add(P2, "theirs", "blood pressure blood pressure", cosines=[0.99])
        self.add(P2, "theirs-meaning", "hypertension", cosines=[0.98])
        self.add(P3, "third-partys", "blood pressure", cosines=[1.0])

    def test_another_partitions_documents_are_never_returned(self):
        for policy in (search_policy(self.rag.config), tool_policy(self.rag.config), recall_policy(self.rag.config)):
            for targets in ({P1: TARGET}, {}):
                with self.subTest(policy=policy.name, targets=sorted(targets)):
                    result = self.search(policy=policy, targets=targets)
                    self.assertEqual(self.keys(result), ["mine"])
                    self.assertEqual({h.ref.partition for h in result.hits}, {P1})
        self.assertTrue(all(s["partitions"] == [P1] for s in self.text.searches))
        self.assertTrue(all(s["partition"] == P1 for s in self.vectors.searches))

    def test_a_target_of_a_partition_that_is_not_searched_is_refused(self):
        with self.assertRaises(ValueError) as raised:
            self.search(targets={P1: TARGET, P2: EmbedTarget(SPEC_B.id, "key-two")})
        for private in (P1, P2, "key-one", "key-two", QUERY):
            self.assertNotIn(private, str(raised.exception))
        self.assertEqual(self.rag.vendors["other"].calls + self.vendor.calls, [])
        self.assertEqual(self.text.searches + self.vectors.searches, [])

    def test_a_store_that_leaks_another_partition_is_not_believed(self):
        class LeakyText(RecordingText):
            def search(self, partitions, terms, **kw):
                return MemoryText.search(self, [P1, P2, P3], terms, **kw)

        class LeakyVectors(RecordingVectors):
            def search(self, partition, spec, vector, **kw):
                return [hit for p in (P1, P2, P3) for hit in MemoryVectors.search(self, p, spec, vector, **kw)]

        leaky_text, leaky_vectors = LeakyText(), LeakyVectors()
        leaky_text._items, leaky_vectors._rows = self.text._items, self.vectors._rows
        for policy in (search_policy(self.rag.config), tool_policy(self.rag.config)):
            result = self.search(rag=self.make_rag(text=leaky_text, vectors=leaky_vectors), policy=policy)
            with self.subTest(policy=policy.name):
                self.assertEqual(self.keys(result), ["mine"])
                self.assertEqual({h.ref.partition for h in result.hits}, {P1})
        self.assertTrue(all(ref.partition == P1 for refs in leaky_text.gets for ref in refs))

    def test_filters_reach_both_legs_and_an_empty_one_matches_nothing(self):
        self.add(P1, "in-scope", "blood pressure in space", cosines=[0.9], scope="space-1", parent="thread-1")
        self.add(P1, "meaning-in-scope", "hypertension", cosines=[0.8], scope="space-1", parent="thread-2")
        self.add(P1, "task", "blood pressure task", cosines=[0.9], kind="task", scope="space-1")
        self.assertEqual(sorted(self.keys(self.search(scopes=["space-1"]))), ["in-scope", "meaning-in-scope", "task"])
        self.assertEqual(sorted(self.keys(self.search(scopes=["space-1"], kinds=["memory"]))), ["in-scope", "meaning-in-scope"])
        self.assertEqual(self.keys(self.search(parents=["thread-2"])), ["meaning-in-scope"])
        self.assertEqual(self.keys(self.search(kinds=["task"])), ["task"])
        for empty in ({"kinds": []}, {"scopes": []}, {"parents": []}):
            with self.subTest(empty=empty):
                self.assertEqual(self.search(**empty).items, [])


class StaleVectorsTest(HybridCase):
    def test_a_vector_hit_the_text_index_no_longer_holds_is_dropped(self):
        self.add(P1, "kept", "hypertension", cosines=[0.9])
        self.add(P1, "deleted", "a reading at dawn", cosines=[0.95])
        self.add(P1, "shrunk", chunks=["a note", "hypertension again"], cosines=[None, 0.97])
        self.text.remove(P1, "memory", "deleted")
        self.text.put(Doc(P1, "memory", "shrunk", "a note", version=1), [Chunk(0, "a note")])
        result = self.search()
        self.assertEqual(self.keys(result), ["kept"])
        self.assertEqual(result.hits[0].vector_rank, 1)
        self.assertEqual(self.text.gets, [[ChunkRef(P1, "memory", "shrunk", 1), ChunkRef(P1, "memory", "deleted", 0),
                                           ChunkRef(P1, "memory", "kept", 0)]])

    def test_a_stale_vector_does_not_keep_a_one_word_hit(self):
        self.add(P1, "item", chunks=["blood donation drive", "hypertension at dawn"], cosines=[None, 0.9])
        self.text.put(Doc(P1, "memory", "item", "blood donation drive", version=1), [Chunk(0, "blood donation drive")])
        self.assertEqual(self.search(policy=recall_policy(self.rag.config)).items, [])

    def test_a_vector_hit_whose_item_moved_out_of_the_filter_is_dropped(self):
        self.add(P1, "moved", "hypertension", cosines=[0.9], scope="space-1")
        self.add(P1, "stayed", "a reading at dawn", cosines=[0.8], scope="space-1")
        self.text.put(Doc(P1, "memory", "moved", "hypertension", version=1, scope="space-2"), [Chunk(0, "hypertension")])
        self.assertEqual(self.keys(self.search(scopes=["space-1"])), ["stayed"])
        self.assertEqual(self.keys(self.search(scopes=["space-2"])), [])
        self.assertEqual(sorted(self.keys(self.search())), ["moved", "stayed"])

    def test_the_text_of_a_chunk_both_legs_found_is_not_fetched_again(self):
        self.add(P1, "both", "blood pressure log", cosines=[0.9])
        self.search()
        self.assertEqual(self.text.gets, [])


class UsageTest(HybridCase):
    def setUp(self):
        super().setUp()
        self.usage = []
        self.rag.on_usage = lambda *args: self.usage.append(args)
        self.add(P1, "one", "blood pressure log", cosines=[0.9])

    def test_usage_is_reported_once_per_vector_for_whoever_searches(self):
        self.add(P1, "two", "blood pressure cuff", spec=SPEC_B, cosines=[0.8])
        self.add(P2, "three", "blood pressure chart", cosines=[0.8])
        self.search(partitions=(P1, P2), earlier=earlier_b)
        self.assertEqual(self.usage, [(P1, SPEC, 2, 1, "query"), (P1, SPEC_B, 2, 1, "query")])

    def test_no_usage_without_an_embedding(self):
        self.search(targets={})
        self.vendor.online = False
        self.search()
        self.rag.vendors["hash"] = FailingVendor(EmbeddingError("rate_limited"))
        with self.assertLogs(hybrid_module.logger, level="WARNING"):
            self.search()
        self.search("  ")
        self.assertEqual(self.usage, [])

    def test_usage_is_reported_even_when_the_vector_store_then_fails(self):
        class Down(RecordingVectors):
            def search(self, partition, spec, vector, **kw):
                raise TimeoutError()

        self.rag.vectors = Down()
        with self.assertLogs(hybrid_module.logger, level="WARNING"):
            self.assertEqual(self.search().mode, MODE_KEYWORD_ONLY)
        self.assertEqual(self.usage, [(P1, SPEC, 2, 1, "query")])

    def test_usage_is_reported_when_the_paid_answer_can_not_be_used(self):
        error = EmbeddingError("bad_response")
        error.answered = EmbedResult((), 7)
        self.rag.vendors["hash"] = FailingVendor(error)
        with self.assertLogs(hybrid_module.logger, level="WARNING"):
            self.assertEqual(self.search().mode, MODE_KEYWORD_ONLY)
        self.assertEqual(self.usage, [(P1, SPEC, 7, 1, "query")])

    def test_a_failing_usage_hook_does_not_fail_the_search(self):
        def broken(*args):
            raise RuntimeError("the usage table is down")

        self.rag.on_usage = broken
        with self.assertLogs("encoding_library.core.pipeline.batch", level="WARNING") as logs:
            result = self.search()
        self.assertEqual((result.mode, self.keys(result)), (MODE_HYBRID, ["one"]))
        self.assertNotIn("usage table", "\n".join(logs.output))
        self.assertEqual(self.sink.total(metrics.ADAPTER_ERRORS, adapter="pipeline", operation="on_usage"), 1)

    def test_a_rag_without_the_hook_searches(self):
        del self.rag.on_usage
        self.assertEqual(self.search().mode, MODE_HYBRID)


class MetricsTest(HybridCase):
    def test_a_search_emits_the_request_the_legs_and_the_results(self):
        self.add(P1, "both", "blood pressure log", cosines=[0.9])
        self.add(P1, "weak", "blood pressure cuff", cosines=[0.3])
        self.add(P1, "one-word", "blood donation", embed=False)
        self.add(P1, "meaning", "hypertension", cosines=[0.8])
        result = self.search(policy=tool_policy(self.rag.config))
        self.assertEqual(sorted(self.keys(result)), ["both", "meaning", "weak"])
        self.assertEqual(self.sink.total(metrics.SEARCH_REQUESTS, policy=POLICY_TOOL, mode=MODE_HYBRID), 1)
        self.assertEqual(self.sink.total(metrics.SEARCH_REQUESTS), 1)
        for leg in ("keyword", "vector", "total"):
            with self.subTest(leg=leg):
                (seconds,) = self.observed(metrics.SEARCH_LATENCY, leg=leg)
                self.assertGreaterEqual(seconds, 0.0)
        self.assertEqual(len(self.observed(metrics.SEARCH_LATENCY)), 3)
        self.assertEqual(self.observed(metrics.LEG_HITS, leg="keyword"), [2])
        self.assertEqual(self.observed(metrics.LEG_HITS, leg="vector"), [2])
        self.assertEqual(self.observed(metrics.FUSED_RESULTS), [3])
        self.assertEqual(self.sink.total(metrics.VECTOR_FLOOR_DROPPED), 1)
        self.assertEqual(self.sink.total(metrics.MIN_TERMS_DROPPED), 1)
        self.assertLessEqual(self.sink.names(), metrics.NAMES)

    def test_no_label_carries_the_query_or_a_partition(self):
        self.add(P1, "both", "blood pressure log", cosines=[0.9])
        self.search(policy=recall_policy(self.rag.config))
        labels = {(k, v) for _, pairs in list(self.sink.counts) + list(self.sink.observations) for k, v in pairs}
        self.assertEqual({k for k, _ in labels}, {"policy", "mode", "leg", "model"})
        self.assertEqual({v for _, v in labels}, {POLICY_RECALL, MODE_HYBRID, "keyword", "vector", "total", SPEC.name})

    def test_the_total_is_timed_when_the_text_index_fails(self):
        class Down(RecordingText):
            def search(self, partitions, terms, **kw):
                raise ConnectionError()

        with self.assertRaises(ConnectionError):
            self.search(rag=self.make_rag(text=Down()))
        self.assertEqual(len(self.observed(metrics.SEARCH_LATENCY, leg="total")), 1)
        self.assertEqual(self.sink.total(metrics.SEARCH_REQUESTS), 0)


class ListedText:
    """A text index that answers with a prepared list."""

    def __init__(self, order: Sequence[str]):
        self.chunks = {key: StoredChunk(ChunkRef(P1, "memory", key, 0), f"text of {key}") for key in order}
        self.order = list(order)

    def search(self, partitions, terms, **kw):
        return [TextHit(self.chunks[key], float(len(self.order) - n), 5) for n, key in enumerate(self.order)]

    def get(self, refs):
        return [StoredChunk(ref, f"text of {ref.key}") for ref in refs]


class ListedVectors:
    def __init__(self, order: Sequence[str]):
        self.order = list(order)

    def search(self, partitions, spec, vector, **kw):
        return [VectorHit(ChunkRef(P1, "memory", key, 0), 0.99 - n * 0.001) for n, key in enumerate(self.order)]


class RankPropertyTest(HybridCase):
    def test_found_by_both_legs_never_ranks_below_found_by_one_at_the_worse_rank_or_later(self):
        rng = random.Random(20261226)
        for case in range(300):
            keys = [f"item-{n}" for n in range(rng.randint(1, 40))]
            by_words = rng.sample(keys, rng.randint(0, len(keys)))
            by_meaning = rng.sample(keys, rng.randint(0, len(keys)))
            granularity = rng.choice((GRANULARITY_ITEM, GRANULARITY_CHUNK))
            rag = self.make_rag(RagConfig(rrf_k=rng.choice((1, 10, 60)), candidates=50), text=ListedText(by_words),
                                vectors=ListedVectors(by_meaning))
            policy = Policy("property", min_terms=rng.choice((1, 2)), match_all=rng.random() < 0.5,
                            granularity=granularity)
            result = self.search("some words here", rag=rag, policy=policy, top_n=100)
            place = {hit.ref.key: n for n, hit in enumerate(result.hits)}
            self.assertEqual(set(place), set(by_words) | set(by_meaning))
            self.assertEqual(len(place), len(result.hits))
            scores = [hit.score for hit in result.hits]
            self.assertEqual(scores, sorted(scores, reverse=True))
            both = [h for h in result.hits if h.match == MATCH_BOTH]
            single = [h for h in result.hits if h.match != MATCH_BOTH]
            for hit in result.hits:
                self.assertEqual(hit.keyword_rank, by_words.index(hit.ref.key) + 1 if hit.ref.key in by_words else None)
                self.assertEqual(hit.vector_rank, by_meaning.index(hit.ref.key) + 1 if hit.ref.key in by_meaning else None)
            for twice in both:
                worse = max(twice.keyword_rank, twice.vector_rank)
                for once in single:
                    if (once.keyword_rank or once.vector_rank) >= worse:
                        self.assertLess(place[twice.ref.key], place[once.ref.key],
                                        f"case {case}: {twice.ref.key} at {twice.keyword_rank},{twice.vector_rank}")

    def test_hits_are_plain_hit_records(self):
        self.add(P1, "both", "blood pressure log", cosines=[0.9])
        result = self.search()
        self.assertIsInstance(result.hits[0], Hit)
        self.assertIsInstance(result.items[0], Item)


if __name__ == "__main__":
    unittest.main()
