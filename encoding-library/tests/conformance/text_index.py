"""What every TextIndex answers, whatever keeps the chunks.

A subclass is a unittest.TestCase that also provides make(): the index under
test, empty, called once a test. Orders are asserted only where the port fixes
them; where two chunks are equally good any order passes.
"""
from conformance.named import OverAnAdapter
from encoding_library.adapters.memory import HashVendor, MemoryPending, MemoryVectors
from encoding_library.core.config import MODE_SYNC, RagConfig
from encoding_library.core.pipeline.stores import PendingItem
from encoding_library.core.rag import Rag, embed_everything
from encoding_library.core.registry import ModelSpec, StaticRegistry
from encoding_library.core.search import terms as search_terms
from encoding_library.core.types import WORDS_ONLY, Chunk, ChunkRef, Doc, EmbedTarget

MINE = "partition-mine"
OTHER = "partition-other"
MEMORY = "memory"
INSTRUCTION = "instruction"

# Text that a store's own tokenizer, or a query language, reads differently from core.search.terms.
TRICKY = ("snake_case_name", "useEffect2", "café", "cafe", "cafe\u0301", "naïve", "日本語のテキスト", "日本語の文章を検索する",
          "机器学习模型很有用", "검색어를 입력", "emoji 🎉 word", "file.name.ext", "path/to/file", "it's", "e-mail",
          "MiXeD CaSe", "team@example.com", "https://example.com/docs/setup?x=1&y=2", "__init__", "_lead trail_",
          "1_000", "v2.0.1", "x=y+1", "50%", "C++ C#", "İstanbul", "ΟΔΟΣ", "straße STRASSE", "हिन्दी", "x\u200dy",
          "ﬁle", "①②", "tab\tnew\nline", "back\\slash", "'quoted'", '"double"', "a:b:*", "{a, b}", "NEAR(a b)", "a-b")
HOSTILE = ('"', '""', '"unclosed', "*", "a*", "'", "''", "(", ")", "()", "AND", "OR", "NOT", "NEAR", "NEAR(", "a AND",
           "NOT a", "a:b", "words:a", "a & b", "a | b", "!a", "<->", ":*", "a:*", "\\", "\\'", "%", "_", "%_%", "--", ";",
           "^a", "+a", "-a", "{a}", "\x00", "a\x00b", "\ud800", "🎉", "$1", ":count", "%s", "%(limit)s", "?",
           "'; DROP TABLE rag_chunks; --")


def doc(key, *, partition=MINE, kind=MEMORY, version=1, text="", **fields) -> Doc:
    return Doc(partition=partition, kind=kind, key=key, text=text, version=version, **fields)


class TextIndexConformance(OverAnAdapter):
    def make(self):
        raise NotImplementedError

    def made(self):
        return self.index

    def setUp(self):
        super().setUp()
        self.index = self.make()

    # --- helpers -------------------------------------------------------------
    def put(self, key, *texts, **fields) -> Doc:
        document = doc(key, **fields)
        self.index.put(document, [Chunk(n, text) for n, text in enumerate(texts)])
        return document

    def find(self, query, *, partitions=(MINE,), match_all=True, identifiers=False, **filters):
        words = search_terms.identifier_words(query) if identifiers else ()
        return self.index.search(list(partitions), search_terms.query_terms(query), match_all=match_all,
                                 identifier_words=words, **filters)

    def found(self, query, **kw) -> set:
        hits = self.find(query, **kw)
        refs = [hit.chunk.ref for hit in hits]
        self.assertEqual(len(refs), len(set(refs)), "a chunk is returned once")
        return {ref.key for ref in refs}

    # --- put, remove ---------------------------------------------------------
    def test_a_chunk_is_found_as_soon_as_it_is_put(self):
        self.put("a", "the kettle is on the stove", "the garden needs water")
        self.assertEqual([hit.chunk.ref for hit in self.find("garden")], [ChunkRef(MINE, MEMORY, "a", 1)])

    def test_a_hit_carries_the_stored_chunk(self):
        meta = {"title": "Tea", "nested": {"tags": ["x", "ü"], "count": 2}, "none": None, "flag": True}
        self.put("a", "kettle", version=7, scope="s", parent="p", created_at="2026-12-01T00:00:00Z", meta=meta)
        chunk = self.find("kettle")[0].chunk
        self.assertEqual((chunk.text, chunk.version, chunk.scope, chunk.parent, chunk.created_at, dict(chunk.meta)),
                         ("kettle", 7, "s", "p", "2026-12-01T00:00:00Z", meta))
        self.assertEqual(self.index.get([chunk.ref]), [chunk])
        self.assertEqual(self.index.chunks(MINE, MEMORY, "a"), [chunk])

    def test_an_item_marked_words_only_is_found_and_never_embedded(self):
        vendor, vectors, pending = HashVendor(), MemoryVectors(), MemoryPending()
        spec = ModelSpec(id="hash/small", vendor="hash", name="small", dims=8, max_tokens=8000)
        rag = Rag(RagConfig(), text=self.index, vectors=vectors, vendors={"hash": vendor}, pending=pending,
                  registry=StaticRegistry([spec]), may_embed=embed_everything,
                  chunker=lambda text, params: [Chunk(0, text)])
        rag.register_kind(MEMORY, mode=MODE_SYNC)
        target = EmbedTarget(spec.id, None)
        rag.ingest(doc("a", meta={WORDS_ONLY: True}, text="kettle"), target=target)
        self.assertEqual(rag.queue_missing(MINE, MEMORY, target).queued, 0)
        pending.upsert(PendingItem(MINE, MEMORY, "a", 1, MODE_SYNC))
        rag.embed_pending(targets=lambda partition: target)
        self.assertEqual((vectors.count(MINE, spec, MEMORY), pending.counts()), (0, {}))
        self.assertEqual(self.found("kettle"), {"a"})

    def test_a_put_replaces_every_chunk_of_the_item(self):
        self.put("a", "kettle", "stove", "teapot")
        self.put("a", "garden", version=2)
        self.assertEqual(self.found("kettle") | self.found("stove") | self.found("teapot"), set())
        self.assertEqual(self.found("garden"), {"a"})
        self.assertEqual((self.index.count(MINE), self.index.version(MINE, MEMORY, "a")), (1, 2))

    def test_a_put_of_the_same_version_replaces(self):
        self.put("a", "kettle", version=3)
        self.put("a", "garden", version=3)
        self.assertEqual((self.found("kettle"), self.found("garden")), (set(), {"a"}))

    def test_a_put_of_an_older_version_changes_nothing(self):
        self.put("a", "kettle", version=3)
        self.put("a", "garden", version=2)
        self.put("a", version=2)
        self.assertEqual((self.found("kettle"), self.found("garden")), ({"a"}, set()))
        self.assertEqual(self.index.version(MINE, MEMORY, "a"), 3)

    def test_a_put_without_chunks_removes_the_item(self):
        self.put("a", "kettle")
        self.put("a", version=2)
        self.assertEqual((self.found("kettle"), self.index.count(MINE)), (set(), 0))
        self.assertIsNone(self.index.version(MINE, MEMORY, "a"))

    def test_remove_takes_one_item_and_says_how_many_chunks(self):
        self.put("a", "kettle", "kettle")
        self.put("b", "kettle")
        self.put("a", "kettle", kind=INSTRUCTION)
        self.put("a", "kettle", partition=OTHER)
        self.assertEqual(self.index.remove(MINE, MEMORY, "a"), 2)
        self.assertEqual(self.index.remove(MINE, MEMORY, "a"), 0)
        self.assertEqual({hit.chunk.ref.item for hit in self.find("kettle", partitions=(MINE, OTHER))},
                         {(MINE, MEMORY, "b"), (MINE, INSTRUCTION, "a"), (OTHER, MEMORY, "a")})

    def test_remove_partition_takes_everything_of_one_partition(self):
        # The other partition holds items of the same kind and key.
        for partition in (MINE, OTHER):
            for n in range(7):
                self.put(f"k{n}", "kettle", "stove_top", kind=(MEMORY, INSTRUCTION)[n % 2], partition=partition)
        self.assertEqual(self.index.remove_partition(MINE), 14)
        self.assertEqual(self.index.remove_partition(MINE), 0)
        self.assertEqual((self.index.count(MINE), self.index.count(OTHER)), (0, 14))
        self.assertEqual(self.found("kettle"), set())
        self.assertEqual(self.found("tove_t", identifiers=True), set())
        self.assertEqual({hit.chunk.ref.partition for hit in self.find("kettle", partitions=(MINE, OTHER))}, {OTHER})

    # --- chunks, get, version, count -----------------------------------------
    def test_chunks_come_in_order(self):
        texts = [f"piece number {n}" for n in range(12)]
        self.put("a", *texts)
        chunks = self.index.chunks(MINE, MEMORY, "a")
        self.assertEqual([(chunk.ref.n, chunk.text) for chunk in chunks], list(enumerate(texts)))
        self.assertEqual(self.index.chunks(MINE, MEMORY, "nothing"), [])

    def test_get_keeps_the_order_asked_and_leaves_out_what_is_missing(self):
        self.put("a", "kettle", "stove")
        self.put("b", "garden")
        first, second = ChunkRef(MINE, MEMORY, "b", 0), ChunkRef(MINE, MEMORY, "a", 1)
        missing = [ChunkRef(MINE, MEMORY, "a", 9), ChunkRef(MINE, INSTRUCTION, "a", 0), ChunkRef(OTHER, MEMORY, "a", 0),
                   ChunkRef(MINE, MEMORY, "zz", 0)]
        self.assertEqual([chunk.ref for chunk in self.index.get([missing[0], first, *missing[1:], second])], [first, second])
        self.assertEqual(self.index.get([]), [])
        self.assertEqual(self.index.get(missing), [])

    def test_get_answers_for_hundreds_of_refs(self):
        self.put("a", *(f"piece {n}" for n in range(450)))
        refs = [ChunkRef(MINE, MEMORY, "a", n) for n in reversed(range(450))]
        self.assertEqual([chunk.ref for chunk in self.index.get(refs)], refs)

    def test_version_and_count(self):
        self.put("a", "kettle", "stove", version=1_797_760_805_250)
        self.put("b", "kettle", kind=INSTRUCTION)
        self.assertEqual(self.index.version(MINE, MEMORY, "a"), 1_797_760_805_250)
        self.assertIsNone(self.index.version(MINE, INSTRUCTION, "a"))
        self.assertEqual((self.index.count(MINE), self.index.count(MINE, MEMORY), self.index.count(MINE, "part")), (3, 2, 0))

    # --- partitions (another customer's data) --------------------------------
    def pages(self, limit, *, partition=MINE, kind=MEMORY) -> list[list[tuple[str, int]]]:
        out, after = [], None
        while True:
            page = self.index.items(partition, kind, after=after, limit=limit)
            out.append(page)
            if len(page) < limit:
                return out
            after = page[-1][0]

    def test_items_come_once_each_with_their_version_in_pages(self):
        keys = ["b", "a", "A", "é", "z#1|2", "conv:9", "a b", "ключ", "10", "9", "_", "%", "'", "aa"]
        for n, key in enumerate(keys):
            self.put(key, *[f"chunk {i}" for i in range(n % 3 + 1)], version=n + 1)
        everything = {(key, n + 1) for n, key in enumerate(keys)}
        for limit in (1, 3, 7, 14, 100):
            with self.subTest(limit=limit):
                pages = self.pages(limit)
                listed = [item for page in pages for item in page]
                self.assertEqual((len(listed), set(listed)), (len(keys), everything))
                self.assertTrue(all(len(page) == limit for page in pages[:-1]))
        self.assertEqual(self.index.items(MINE, MEMORY), [item for page in self.pages(1) for item in page])

    def test_items_are_of_one_partition_and_kind(self):
        self.put("mine", "one")
        self.put("theirs", "two", partition=OTHER)
        self.put("memo", "three", kind=INSTRUCTION)
        self.assertEqual(self.index.items(MINE, MEMORY), [("mine", 1)])
        self.assertEqual(self.index.items(OTHER, MEMORY), [("theirs", 1)])
        self.assertEqual(self.index.items(MINE, "unheard"), [])
        self.assertEqual(self.index.items(MINE, MEMORY, limit=0), [])

    def test_items_of_one_parent(self):
        for n in range(6):
            self.put(f"m{n}", "one", "two", parent=f"conv-{n % 2}", version=n + 1)
        self.put("orphan", "three")
        self.put("memo", "four", kind=INSTRUCTION, parent="conv-1")
        self.put("theirs", "five", partition=OTHER, parent="conv-1")
        self.assertEqual(self.index.items(MINE, MEMORY, parent="conv-1"), [("m1", 2), ("m3", 4), ("m5", 6)])
        self.assertEqual(self.index.items(MINE, MEMORY, parent="conv-1", limit=2), [("m1", 2), ("m3", 4)])
        self.assertEqual(self.index.items(MINE, MEMORY, parent="conv-1", after="m3", limit=2), [("m5", 6)])
        self.assertEqual(self.index.items(OTHER, MEMORY, parent="conv-1"), [("theirs", 1)])
        for parent in ("conv-9", "", "%", "conv-1' OR 1=1 --"):
            self.assertEqual(self.index.items(MINE, MEMORY, parent=parent), [])
        self.put("m1", "moved", parent="conv-0", version=9)
        self.assertEqual(self.index.items(MINE, MEMORY, parent="conv-1"), [("m3", 4), ("m5", 6)])
        self.assertEqual(len(self.index.items(MINE, MEMORY)), 7)

    def test_an_item_put_or_removed_between_pages_hides_no_other(self):
        for key in ("a", "b", "c", "d", "e"):
            self.put(key, "text")
        first = self.index.items(MINE, MEMORY, limit=2)
        self.index.remove(MINE, MEMORY, first[0][0])
        self.index.remove(MINE, MEMORY, first[1][0])
        rest = self.index.items(MINE, MEMORY, after=first[1][0], limit=10)
        self.assertEqual({key for key, _ in first + rest}, {"a", "b", "c", "d", "e"})

    def test_another_partition_is_never_read(self):
        self.put("a", "kettle parse_config")
        asked = dict(partitions=(OTHER,))
        self.assertEqual(self.found("kettle", **asked), set())
        self.assertEqual(self.found("kettle", match_all=False, **asked), set())
        self.assertEqual(self.found("rse_conf", identifiers=True, **asked), set())
        self.assertEqual(self.found("kettle", keys=["a"], **asked), set())
        self.assertEqual(self.index.chunks(OTHER, MEMORY, "a"), [])
        self.assertEqual(self.index.get([ChunkRef(OTHER, MEMORY, "a", 0)]), [])
        self.assertIsNone(self.index.version(OTHER, MEMORY, "a"))
        self.assertEqual(self.index.count(OTHER), 0)

    def test_another_partition_is_never_changed(self):
        self.put("a", "kettle", version=5)
        self.assertEqual((self.index.remove(OTHER, MEMORY, "a"), self.index.remove_partition(OTHER)), (0, 0))
        self.put("a", partition=OTHER, version=9)
        self.put("a", "garden", partition=OTHER, version=9)
        self.assertEqual((self.found("kettle"), self.index.version(MINE, MEMORY, "a")), ({"a"}, 5))

    def test_only_the_partitions_named_are_searched(self):
        for partition in (MINE, OTHER, "partition-third"):
            self.put("a", "kettle", partition=partition)
        hits = self.find("kettle", partitions=(MINE, "partition-third"))
        self.assertEqual({hit.chunk.ref.partition for hit in hits}, {MINE, "partition-third"})
        self.assertEqual(self.found("kettle", partitions=()), set())
        self.assertEqual(self.found("kettle", partitions=("%", "partition-_ine", MINE.upper())), set())

    # --- filters -------------------------------------------------------------
    def _filtered(self):
        self.put("a", "kettle left_over", scope="red", parent="one")
        self.put("b", "kettle left_over", scope="blue", parent="two", kind=INSTRUCTION)
        self.put("c", "kettle left_over")

    def test_filters_keep_what_they_name(self):
        self._filtered()
        for match_all in (True, False):
            for query, identifiers in (("kettle", False), ("eft_ov", True)):
                with self.subTest(query=query, match_all=match_all):
                    asked = dict(match_all=match_all, identifiers=identifiers)
                    self.assertEqual(self.found(query, **asked), {"a", "b", "c"})
                    self.assertEqual(self.found(query, kinds=[MEMORY], **asked), {"a", "c"})
                    self.assertEqual(self.found(query, kinds=[MEMORY, INSTRUCTION], **asked), {"a", "b", "c"})
                    self.assertEqual(self.found(query, scopes=["red"], **asked), {"a"})
                    self.assertEqual(self.found(query, parents=["one", "two"], **asked), {"a", "b"})
                    self.assertEqual(self.found(query, keys=["a", "c", "nothing"], **asked), {"a", "c"})
                    self.assertEqual(self.found(query, kinds=[MEMORY], scopes=["blue"], **asked), set())
                    self.assertEqual(self.found(query, kinds=[INSTRUCTION], scopes=["blue"], parents=["two"], keys=["b"], **asked),
                                     {"b"})

    def test_an_empty_filter_matches_nothing_and_none_does_not_filter(self):
        self._filtered()
        for name in ("kinds", "scopes", "parents", "keys"):
            with self.subTest(name):
                self.assertEqual(self.found("kettle", identifiers=True, **{name: []}), set())
                self.assertEqual(self.found("kettle", **{name: None}), {"a", "b", "c"})

    def test_a_filter_may_name_the_chunks_without_a_scope_or_parent(self):
        self._filtered()
        self.assertEqual(self.found("kettle", scopes=[None]), {"c"})
        self.assertEqual(self.found("kettle", scopes=[None, "red"]), {"a", "c"})
        self.assertEqual(self.found("kettle", parents=[None, "two"]), {"b", "c"})

    def test_keys_name_items_in_every_partition_and_kind_searched(self):
        for partition in (MINE, OTHER):
            for kind in (MEMORY, INSTRUCTION):
                for key in ("shared", "beside"):
                    self.put(key, "kettle left_over", partition=partition, kind=kind)
        both = (MINE, OTHER)
        for query, identifiers in (("kettle", False), ("eft_ov", True)):
            with self.subTest(query):
                def items(**filters):
                    return {hit.chunk.ref.item for hit in self.find(query, identifiers=identifiers, **filters)}

                self.assertEqual(items(partitions=both, keys=["shared"]),
                                 {(p, k, "shared") for p in both for k in (MEMORY, INSTRUCTION)})
                self.assertEqual(items(partitions=both, keys=["shared"], kinds=[MEMORY]), {(p, MEMORY, "shared") for p in both})
                self.assertEqual(items(partitions=(OTHER,), keys=["shared"], kinds=[MEMORY]), {(OTHER, MEMORY, "shared")})
                self.assertEqual(items(partitions=both, keys=[]), set())
                self.assertEqual(items(partitions=both, keys=["share", "SHARED", "%"]), set())

    def test_thousands_of_keys(self):
        for n in range(20):
            self.put(f"k{n:04d}", "kettle left_over", partition=(MINE, OTHER)[n % 2])
        keys = [f"k{n:04d}" for n in range(5, 5005)]
        expected = {f"k{n:04d}" for n in range(5, 20)}
        self.assertEqual(self.found("kettle", partitions=(MINE, OTHER), keys=keys), expected)
        self.assertEqual(self.found("eft_ov", partitions=(MINE, OTHER), keys=keys, identifiers=True), expected)

    # --- terms ---------------------------------------------------------------
    def test_match_all_wants_every_term(self):
        self.put("both", "the kettle and the garden")
        self.put("one", "the kettle")
        self.assertEqual(self.found("kettle garden"), {"both"})
        self.assertEqual(self.found("garden kettle"), {"both"})
        self.assertEqual([hit.matched_terms for hit in self.find("kettle garden")], [2])

    def test_match_all_takes_the_last_term_as_a_prefix_and_only_the_last(self):
        self.put("a", "kettle garden")
        self.assertEqual(self.found("kettle gard"), {"a"})
        self.assertEqual(self.found("gard"), {"a"})
        self.assertEqual(self.found("kett garden"), set())
        self.assertEqual([hit.matched_terms for hit in self.find("kettle gard")], [2])

    def test_any_term_matches_and_none_is_a_prefix_without_match_all(self):
        self.put("both", "kettle and garden")
        self.put("one", "garden")
        self.put("none", "gardener")
        self.assertEqual(self.found("kettle garden", match_all=False), {"both", "one"})
        self.assertEqual(self.found("kett gard", match_all=False), set())

    def test_chunks_holding_more_distinct_terms_come_first(self):
        self.put("one", "garden " * 9)
        self.put("three", "kettle and garden and stove, among a good many other words that make this one a longer text")
        self.put("two", "garden with a stove")
        hits = self.find("kettle garden stove", match_all=False)
        self.assertEqual([(hit.chunk.ref.key, hit.matched_terms) for hit in hits], [("three", 3), ("two", 2), ("one", 1)])

    def test_ranks_never_rise(self):
        for n in range(12):
            self.put(f"k{n}", "kettle " * (n % 4 + 1) + "stove " * (n % 3) + "word " * n)
        for match_all in (True, False):
            ranks = [hit.rank for hit in self.find("stove kettle", match_all=match_all, identifiers=True)]
            self.assertEqual(ranks, sorted(ranks, reverse=True))

    def test_a_denser_chunk_comes_before_one_equal_but_longer(self):
        self.put("long", "kettle " + "word " * 60)
        self.put("short", "kettle word")
        self.put("else", "nothing of it")
        self.assertEqual([hit.chunk.ref.key for hit in self.find("kettle")], ["short", "long"])

    def test_the_limit(self):
        for n in range(9):
            self.put(f"k{n}", "kettle left_over", "kettle")
        self.assertEqual(len(self.find("kettle", limit=4)), 4)
        self.assertEqual(len(self.find("kettle", limit=100)), 18)
        self.assertEqual(len(self.find("eft_ov", limit=4, identifiers=True)), 4)
        self.assertEqual(self.find("kettle", limit=0), [])

    def test_a_term_matches_whole_tokens_as_the_shared_tokenizer_cuts_them(self):
        for n, text in enumerate(TRICKY):
            self.put(f"k{n:02d}", text)
        texts = dict(enumerate(TRICKY))
        asked = sorted({token for text in TRICKY for token in search_terms.tokens(text)}
                       | {"file", "ext", "naive", "mail", "strasse", "istanbul", "本", "語", "case_name", "e", "2"})
        for term in asked:
            with self.subTest(term):
                holding = {f"k{n:02d}": 1 for n, text in texts.items() if term in search_terms.tokens(text)}
                hits = self.index.search([MINE], [term], match_all=False)
                self.assertEqual({hit.chunk.ref.key: hit.matched_terms for hit in hits}, holding)
                starting = {f"k{n:02d}" for n, text in texts.items()
                            if any(token.startswith(term) for token in search_terms.tokens(text))}
                self.assertEqual({hit.chunk.ref.key for hit in self.index.search([MINE], [term])}, starting)

    def test_a_word_inside_an_unspaced_sentence_is_found(self):
        self.put("japanese", "日本語の文章を検索する")
        self.put("chinese", "机器学习模型很有用")
        self.assertEqual(self.found("検索"), {"japanese"})
        self.assertEqual(self.found("文章を"), {"japanese"})
        self.assertEqual(self.found("学习模型", match_all=False), {"chinese"})
        self.assertEqual(self.found("語"), {"japanese"})
        self.assertEqual(self.found("索検"), set())

    def test_composed_and_decomposed_accents_are_one_word(self):
        self.put("composed", "a café")
        self.put("decomposed", "a cafe\u0301")
        self.put("plain", "a cafe")
        for query in ("café", "cafe\u0301", "CAFÉ"):
            self.assertEqual(self.found(query), {"composed", "decomposed"})
            self.assertEqual(self.found(query, match_all=False), {"composed", "decomposed"})
        self.assertEqual(self.found("cafe", match_all=False), {"plain"})

    def test_what_a_query_language_would_read_is_only_text(self):
        self.put("a", 'say "kettle" AND (stove) NEAR the_sink')
        self.put("b", "garden")
        for query in HOSTILE:
            for match_all in (True, False):
                with self.subTest(query=query, match_all=match_all):
                    self.found(query, match_all=match_all, identifiers=True)
                    self.found("kettle " + query, match_all=match_all, identifiers=True)
                    # What was asked for, not cut into terms first.
                    self.index.search([MINE], [query, "kettle"], match_all=match_all, identifier_words=[query])
                    self.index.search([MINE], [query], match_all=match_all, kinds=[MEMORY])
        self.assertEqual(self.found('"kettle"* AND'), {"a"})
        self.assertEqual(self.index.count(MINE), 2)

    def test_a_term_no_token_can_equal_matches_nothing(self):
        self.put("a", "kettle stove")
        for term in ("kettle stove", "Kettle", "ket*", '"kettle"', "kettle OR stove"):
            with self.subTest(term):
                self.assertEqual(self.index.search([MINE], [term], match_all=False), [])
                self.assertEqual(self.index.search([MINE], [term], match_all=True), [])
        self.assertEqual([hit.matched_terms for hit in self.index.search([MINE], ["ket*", "stove"], match_all=False)], [1])

    def test_nothing_asked_finds_nothing(self):
        self.put("a", "kettle left_over")
        self.assertEqual(self.index.search([MINE], []), [])
        self.assertEqual(self.index.search([MINE], [], match_all=False), [])

    def test_text_without_a_word_is_kept(self):
        self.put("a", "", "🎉 … !", "kettle")
        self.assertEqual(self.index.count(MINE), 3)
        self.assertEqual([chunk.text for chunk in self.index.chunks(MINE, MEMORY, "a")], ["", "🎉 … !", "kettle"])
        self.assertEqual(self.found("kettle"), {"a"})

    def test_text_a_store_cannot_hold_as_written_is_still_found(self):
        self.put("a", "kettle\x00stove \ud800 garden")
        for word in ("kettle", "stove", "garden"):
            self.assertEqual(self.found(word), {"a"})

    def test_very_long_tokens(self):
        start = "x" * 300
        for n in range(6):
            self.put(f"k{n}", f"{start}{n} kettle")
        self.put("bytes", "é" * 1500)
        self.assertEqual(self.found(f"{start}3", match_all=False), {"k3"})
        hits = self.find(f"{start}4 kettle", match_all=False)
        self.assertEqual((hits[0].chunk.ref.key, [hit.matched_terms for hit in hits]), ("k4", [2, 1, 1, 1, 1, 1]))
        self.assertEqual(self.found(f"{start}5 kettle", limit=1), {"k5"})
        self.assertEqual(self.found(start, limit=10), {f"k{n}" for n in range(6)})
        self.assertEqual(self.found("é" * 1500), {"bytes"})
        self.assertEqual(self.found("é" * 1499, match_all=False), set())

    def test_a_term_repeated_hundreds_of_times(self):
        self.put("a", "kettle " * 700)
        self.put("b", "kettle")
        self.assertEqual(self.found("kettle"), {"a", "b"})

    # --- identifiers ---------------------------------------------------------
    def test_an_identifier_is_found_by_any_part_of_it(self):
        self.put("a", "calls parse_config from src/app/main.py")
        self.put("b", "HttpClient2 retries")
        self.put("c", "kettle")
        for part, key in (("rse_conf", "a"), ("app/ma", "a"), ("ain.py", "a"), ("Client2", "b"), ("tpCl", "b")):
            with self.subTest(part):
                self.assertEqual(self.found(part, identifiers=True), {key})
        self.assertEqual(self.found("rse_conf"), set())

    def test_every_identifier_word_must_be_held(self):
        self.put("a", "parse_config HttpClient2")
        self.put("b", "parse_config")
        self.assertEqual(self.found("rse_con tpClient", identifiers=True), {"a"})
        self.assertEqual(self.found("rse_con tpClienx", identifiers=True), set())

    def test_identifiers_match_as_written(self):
        self.put("a", "HttpClient2")
        self.assertEqual(self.found("httpcl", identifiers=True, match_all=False), set())
        self.assertEqual(self.found("ttpCl", identifiers=True, match_all=False), {"a"})

    def test_identifier_hits_follow_the_word_hits_and_repeat_none(self):
        self.put("ident", "reparse_config")
        self.put("both", "parse_config")
        hits = self.find("parse_config", match_all=False, identifiers=True)
        self.assertEqual([(hit.chunk.ref.key, hit.matched_terms) for hit in hits], [("both", 1), ("ident", 0)])
        self.assertEqual([hit.chunk.ref.key for hit in self.find("parse_config", identifiers=True, limit=1)], ["both"])

    def test_an_identifier_hit_says_how_many_terms_it_holds(self):
        self.put("a", "kettle left_over")
        hits = self.find("kettle eft_ov", identifiers=False, match_all=True)
        self.assertEqual(hits, [])
        hits = self.index.search([MINE], ["kettle", "eft_ov"], identifier_words=["eft_ov"])
        self.assertEqual([hit.matched_terms for hit in hits], [1])
        hits = self.index.search([MINE], ["stove", "left"], identifier_words=["eft_ov"])
        self.assertEqual([hit.matched_terms for hit in hits], [1])

    def test_wildcards_in_an_identifier_word_are_characters(self):
        self.put("a", "left_over parseConfig")
        for word in ("left%", "leftXover", "l%r", "_eft", "left\\_over", "parse_onfig"):
            with self.subTest(word):
                self.assertEqual(self.index.search([MINE], [], identifier_words=[word]), [])
        self.assertEqual(len(self.index.search([MINE], [], identifier_words=["left_"])), 1)

    def test_identifiers_beyond_ascii(self):
        self.put("a", "über_index and Größe2")
        for part in ("ber_i", "über_", "röße", "öße2"):
            with self.subTest(part):
                self.assertEqual(self.found(part, identifiers=True, match_all=False), {"a"})

    def test_many_identifier_words(self):
        self.put("a", " ".join(f"name_{n:04d}" for n in range(150)))
        words = [f"ame_{n:04d}" for n in range(150)]
        self.assertEqual(len(self.index.search([MINE], [], identifier_words=words)), 1)
        self.assertEqual(self.index.search([MINE], [], identifier_words=[*words, "ame_0150"]), [])
        self.assertEqual(self.index.search([MINE], [], identifier_words=[f"w{n:05d}" for n in range(3000)]), [])
