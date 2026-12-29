"""Items other partitions shared with the searcher: found when granted, and
nothing beside them, whatever a store answers."""
import unittest

from encoding_library.adapters.memory import HashVendor, MemoryRecords, MemoryText, MemoryVectors
from encoding_library.core import Doc, EmbedTarget, ModelSpec, Rag, RagConfig, StaticRegistry, VectorRow, embed_everything
from encoding_library.core import metrics
from encoding_library.core.types import MATCH_KEYWORD, MATCH_SEMANTIC, MODE_HYBRID, MODE_KEYWORD_ONLY, Chunk

ME, OTHER, THIRD = "me", "other", "third"
SPEC = ModelSpec(id="hash/small", vendor="hash", name="small", dims=64, max_tokens=512, floor=0.1)
OTHERS = ModelSpec(id="hash/others", vendor="hash", name="others", dims=32, max_tokens=512, floor=0.1)
TARGET = EmbedTarget(SPEC.id, "my-key")
QUERY = "blood pressure plan"


class KeysSeen(HashVendor):
    """What was asked with which key."""

    def __init__(self):
        super().__init__()
        self.asked = []

    def embed(self, texts, *, spec, key, **kw):
        self.asked.append((key, spec.id, list(texts)))
        return super().embed(texts, spec=spec, key=key, **kw)


class LeakyText(MemoryText):
    """Ignores `keys`."""

    def search(self, partitions, terms, *, keys=None, **kw):
        return super().search(partitions, terms, **kw)


class LeakyVectors(MemoryVectors):
    def search(self, partitions, spec, vector, *, keys=None, **kw):
        return super().search(partitions, spec, vector, **kw)


class GrantsTest(unittest.TestCase):
    def setUp(self):
        self.sink = metrics.MemorySink()
        metrics.set_sink(self.sink, strict=True)
        self.addCleanup(metrics.set_sink, metrics.NullSink())
        self.build()

    def build(self, text=None, vectors=None, records=None, model_of=None):
        self.vendor, self.usage = KeysSeen(), []
        self.text, self.vectors = text or MemoryText(), vectors or MemoryVectors()
        self.rag = Rag(RagConfig(), text=self.text, vectors=self.vectors, records=records,
                       vendors={"hash": self.vendor}, registry=StaticRegistry([SPEC, OTHERS]),
                       may_embed=embed_everything, on_usage=lambda *a: self.usage.append(a))
        for partition, kind, key, body in (
                (ME, "instruction", "mine", "my blood pressure plan"),
                (OTHER, "instruction", "shared", "a shared blood pressure plan for clinics"),
                (OTHER, "instruction", "private", "a private blood pressure plan nobody shared"),
                (OTHER, "memory", "shared", "a memory whose key is the shared instruction's: blood pressure plan"),
                (THIRD, "part", "piece", "blood pressure plan piece"),
                (THIRD, "part", "shared", "another item under the shared key: blood pressure plan")):
            doc = Doc(partition, kind, key, body)
            self.text.put(doc, [Chunk(0, body)])
            spec = (model_of or {}).get(partition, SPEC)
            vector = self.vendor.embed([body], spec=spec, key=None).vectors[0]
            self.vectors.upsert(partition, kind, spec, [VectorRow(key, 0, vector)])
            if records is not None:
                records.put(doc, f"title of {key}")
        self.vendor.calls.clear()
        self.vendor.asked.clear()

    def found(self, grants, targets=None, **kw):
        result = self.rag.search([ME], QUERY, grants=grants, targets=targets, **kw)
        self.mode = result.mode
        return {(item.partition, item.kind, item.key) for item in result.items}

    MINE = (ME, "instruction", "mine")
    SHARED = (OTHER, "instruction", "shared")
    MY_TARGET = {ME: TARGET}

    def test_without_a_grant_only_the_searcher_s_own_items_are_found(self):
        for grants in (None, {}, {OTHER: []}):
            with self.subTest(grants=grants):
                self.assertEqual(self.found(grants, self.MY_TARGET), {self.MINE})

    def test_a_granted_item_is_found_and_nothing_beside_it(self):
        for targets in ({}, self.MY_TARGET):
            with self.subTest(targets=bool(targets)):
                self.assertEqual(self.found({OTHER: [("instruction", "shared")]}, targets), {self.MINE, self.SHARED})

    def test_a_grant_holds_in_its_own_partition_only(self):
        found = self.found({OTHER: [("instruction", "shared")], THIRD: [("part", "piece")]}, self.MY_TARGET)
        self.assertEqual(found, {self.MINE, self.SHARED, (THIRD, "part", "piece")})

    def test_a_store_that_answers_too_much_leaks_nothing(self):
        self.build(LeakyText(), LeakyVectors())
        for targets in ({}, self.MY_TARGET):
            with self.subTest(targets=bool(targets)):
                self.assertEqual(self.found({OTHER: [("instruction", "shared")]}, targets), {self.MINE, self.SHARED})

    def test_the_other_filters_hold_for_granted_items_too(self):
        grants = {OTHER: [("instruction", "shared")], THIRD: [("part", "piece")]}
        self.assertEqual(self.found(grants, self.MY_TARGET, kinds=["part"]), {(THIRD, "part", "piece")})
        self.assertEqual(self.found(grants, self.MY_TARGET, kinds=[]), set())
        self.assertEqual(self.found(grants, self.MY_TARGET, scopes=["build"]), set())

    def test_a_grant_in_the_searcher_s_own_partition_narrows_nothing(self):
        self.assertEqual(self.found({ME: [("instruction", "other")]}, self.MY_TARGET), {self.MINE})

    def test_granted_items_alone_can_be_searched(self):
        result = self.rag.search([], QUERY, grants={OTHER: [("instruction", "shared")]})
        self.assertEqual([(i.partition, i.key) for i in result.items], [(OTHER, "shared")])

    def test_one_model_embeds_the_query_once_for_both(self):
        self.found({OTHER: [("instruction", "shared")]}, self.MY_TARGET)
        self.assertEqual(len(self.vendor.calls), 1)
        self.assertEqual(self.mode, MODE_HYBRID)

    # --- whose key asks ----------------------------------------------------------
    GRANT = {OTHER: [("instruction", "shared")]}
    # Shares one word with the shared item: found by its meaning only.
    MEANING = "pressure valve settings"

    def matches(self, query, *, partitions=(ME,), grants=None, targets=None):
        result = self.rag.search(list(partitions), query, grants=grants or self.GRANT, targets=targets)
        self.mode = result.mode
        return {(item.partition, item.key): item.match for item in result.items}

    def test_the_question_goes_out_with_the_searcher_s_key_and_on_their_bill(self):
        found = self.matches(self.MEANING, targets=self.MY_TARGET)
        self.assertEqual(found[(OTHER, "shared")], MATCH_SEMANTIC)
        self.assertEqual(self.vendor.asked, [("my-key", SPEC.id, [self.MEANING])])
        self.assertEqual(self.usage, [(ME, SPEC, 3, 1, "query")])

    def test_the_target_of_a_partition_that_granted_an_item_is_refused(self):
        owners = EmbedTarget(SPEC.id, "the-owner's-key")
        for partitions, targets in (([ME], {ME: TARGET, OTHER: owners}), ([ME], {OTHER: owners}), ([], {OTHER: owners}),
                                    ([], {ME: TARGET, OTHER: owners}), ([], {ME: TARGET, THIRD: owners}),
                                    ([ME], {ME: TARGET, OTHER: TARGET})):
            with self.subTest(partitions=partitions, targets=list(targets)):
                with self.assertRaises(ValueError) as raised:
                    self.rag.search(partitions, QUERY, grants=self.GRANT, targets=targets)
                for private in (ME, OTHER, THIRD, "key's", "my-key", "blood"):
                    self.assertNotIn(f"'{private}'", str(raised.exception))
                self.assertNotIn("owner's-key", str(raised.exception))
        self.assertEqual((self.vendor.asked, self.usage), ([], []))

    def test_an_item_of_another_model_is_found_by_its_words_only(self):
        self.build(model_of={OTHER: OTHERS})
        self.assertNotIn((OTHER, "shared"), self.matches(self.MEANING, targets=self.MY_TARGET))
        self.assertEqual(self.matches(QUERY, targets=self.MY_TARGET)[(OTHER, "shared")], MATCH_KEYWORD)
        self.assertEqual(self.mode, MODE_HYBRID)
        self.assertEqual({(key, model) for key, model, _ in self.vendor.asked}, {("my-key", SPEC.id)})

    def test_a_searcher_without_a_target_finds_it_by_its_words_only(self):
        for targets in ({}, None, {ME: None}):
            with self.subTest(targets=targets):
                self.assertEqual(self.matches(QUERY, targets=targets)[(OTHER, "shared")], MATCH_KEYWORD)
                self.assertEqual(self.mode, MODE_KEYWORD_ONLY)
        self.assertEqual((self.vendor.asked, self.usage), ([], []))

    def test_granted_items_alone_are_searched_with_the_one_target_of_whoever_searches(self):
        found = self.matches(self.MEANING, partitions=(), targets=self.MY_TARGET)
        self.assertEqual(found, {(OTHER, "shared"): MATCH_SEMANTIC})
        self.assertEqual([key for key, _, _ in self.vendor.asked], ["my-key"])
        self.assertEqual([usage[0] for usage in self.usage], [ME])

    def test_a_searcher_may_be_limited_to_some_of_their_own_items(self):
        doc = Doc(ME, "instruction", "not asked for", "another blood pressure plan of mine")
        self.text.put(doc, [Chunk(0, doc.text)])
        self.vectors.upsert(ME, "instruction", SPEC, [VectorRow(doc.key, 0, self.vendor.embed([doc.text], spec=SPEC, key=None).vectors[0])])
        self.vendor.asked.clear()
        grants = {ME: [("instruction", "mine")], **self.GRANT}
        result = self.rag.search([], self.MEANING, grants=grants, targets=self.MY_TARGET, searcher=ME)
        self.assertEqual({(i.partition, i.key, i.match) for i in result.items},
                         {(ME, "mine", MATCH_SEMANTIC), (OTHER, "shared", MATCH_SEMANTIC)})
        self.assertEqual([key for key, _, _ in self.vendor.asked], ["my-key"])
        self.assertEqual([usage[0] for usage in self.usage], [ME])

    def test_whoever_searches_never_embeds_with_the_target_of_another(self):
        owners = EmbedTarget(SPEC.id, "the-owner's-key")
        for partitions, targets in (([], {OTHER: owners}), ([], {ME: TARGET, OTHER: owners}), ([ME], {OTHER: owners})):
            with self.subTest(partitions=partitions, targets=list(targets)), self.assertRaises(ValueError):
                self.rag.search(partitions, QUERY, grants=self.GRANT, targets=targets, searcher=ME)
        with self.assertRaises(ValueError):
            self.rag.search([], QUERY, grants={ME: [("instruction", "mine")]}, targets=self.MY_TARGET)
        self.assertEqual((self.vendor.asked, self.usage), ([], []))

    def test_a_searcher_with_two_models_asks_a_granting_partition_once_in_each(self):
        self.build(model_of={OTHER: OTHERS})
        mine = {ME: TARGET, "me-too": EmbedTarget(OTHERS.id, "my-other-key"),
                "me-three": EmbedTarget(SPEC.id, "my-third-key")}
        asked = []
        real = self.vectors.search

        def search(partitions, spec, vector, **kw):
            asked.append((list(partitions), spec.id))
            return real(partitions, spec, vector, **kw)

        self.vectors.search = search
        found = self.matches(self.MEANING, partitions=mine, targets=mine)
        self.assertEqual(found[(OTHER, "shared")], MATCH_SEMANTIC)
        self.assertEqual(asked, [([ME], SPEC.id), ([OTHER], SPEC.id), (["me-too"], OTHERS.id), ([OTHER], OTHERS.id),
                                 (["me-three"], SPEC.id)])
        self.assertEqual([usage[0] for usage in self.usage], [ME, "me-too", "me-three"])

    def test_another_customer_s_store_that_fails_takes_nothing_from_the_rest(self):
        class Down(MemoryVectors):
            def search(self, partitions, spec, vector, **kw):
                if OTHER in partitions:
                    raise ConnectionError("the owner's cluster at secret.example is gone")
                return super().search(partitions, spec, vector, **kw)

        self.build(vectors=Down())
        with self.assertLogs("encoding_library.core.search.hybrid", level="WARNING") as logs:
            found = self.matches("pressure valve", grants={**self.GRANT, THIRD: [("part", "piece")]}, targets=self.MY_TARGET)
        self.assertEqual(found, {(ME, "mine"): MATCH_SEMANTIC, (THIRD, "piece"): MATCH_SEMANTIC})
        self.assertEqual(self.mode, MODE_HYBRID)
        self.assertNotIn("secret.example", "".join(logs.output))
        self.assertEqual(self.sink.total(metrics.ADAPTER_ERRORS, adapter="search", operation="vector_search"), 1)
        for query, found in (("pressure valve", ["mine"]), ("zebra", [])):
            with self.subTest(query=query), self.assertLogs("encoding_library.core.search.hybrid", level="WARNING"):
                result = self.rag.search([ME], query, grants=self.GRANT, targets=self.MY_TARGET)
                self.assertEqual(([i.key for i in result.items], result.mode, result.part_failed), (found, MODE_HYBRID, True))

    def test_the_record_store_is_asked_about_the_granting_partition(self):
        self.build(records=MemoryRecords())
        result = self.rag.search([ME], QUERY, grants={OTHER: [("instruction", "shared")]}, targets=self.MY_TARGET)
        self.assertEqual({item.title for item in result.items}, {"title of mine", "title of shared"})

    def test_thousands_of_grants(self):
        grants = {OTHER: [("instruction", f"item-{n}") for n in range(5000)] + [("instruction", "shared")]}
        self.assertEqual(self.found(grants, self.MY_TARGET), {self.MINE, self.SHARED})


class NothingOfACustomerIsLoggedTest(unittest.TestCase):
    def test_a_failed_batch_line_is_logged_without_its_content(self):
        from encoding_library.utils.voyage_batch import parse_batch_results_itemized

        lines = ('not json: my diagnosis is private\n'
                 '{"custom_id": "b0c0", "error": {"code": "bad_input", "message": "my diagnosis is private"}}')
        with self.assertLogs("encoding_library.utils.voyage_batch", "WARNING") as logged:
            parse_batch_results_itemized(lines)
        self.assertEqual(len(logged.output), 2)
        self.assertNotIn("diagnosis", "\n".join(logged.output))

    def test_a_note_s_text_is_not_logged(self):
        from encoding_library.models.memory_request_internal_state import MemoryRequestInternalState
        from encoding_library.processors.note_processor import NoteProcessor

        state = MemoryRequestInternalState.from_dict({
            "customer_id": "CU1", "data_type": "NOTE",
            "raw_data": {"customer_id": "CU1", "note_key": "N1", "note_value": "my diagnosis is private", "title": "t",
                         "client": "web", "created_at": "2026-01-01T00:00:00Z"}})
        with self.assertLogs(level="INFO") as logs:
            self.assertIn("diagnosis", NoteProcessor().get_text_to_encode(state))
        self.assertNotIn("diagnosis", "".join(logs.output))


if __name__ == "__main__":
    unittest.main()
