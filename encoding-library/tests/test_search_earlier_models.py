"""An account that moved to another embedding model is searched in every model
it still has vectors of, until its items are embedded again."""
import unittest
from unittest.mock import patch

from encoding_library.adapters.memory import HashVendor, MemoryRecords, MemoryText, MemoryVectors
from encoding_library.core import (
    Doc, EmbedTarget, ModelSpec, Rag, RagConfig, StaticRegistry, VectorRow, embed_everything, metrics, recall_policy, search_policy,
)
from encoding_library.core.types import MATCH_BOTH, MATCH_KEYWORD, MATCH_SEMANTIC, MODE_HYBRID, MODE_KEYWORD_ONLY, Chunk

ME, OTHER = "me", "other"
NOW = ModelSpec(id="now/large", vendor="now", name="large", dims=4, max_tokens=512, floor=0.6, family="now-1")
SIBLING = ModelSpec(id="now/small", vendor="now", name="small", dims=4, max_tokens=512, floor=0.9, family="now-1")
BEFORE = ModelSpec(id="before/one", vendor="before", name="one", dims=4, max_tokens=512, floor=0.3)
QUERY = "blood pressure plan"
UNLIKE = "marble lantern"


def at(cosine: float) -> list[float]:
    return [cosine, (1 - cosine * cosine) ** 0.5, 0.0, 0.0]


class Vendor(HashVendor):
    """Every query's vector is at(1), so an item stored at(c) has the cosine c."""

    def __init__(self):
        super().__init__()
        self.asked = []

    def embed(self, texts, *, spec, key, **kw):
        self.asked.append((spec.id, key))
        result = super().embed(texts, spec=spec, key=key, **kw)
        return type(result)([at(1.0) for _ in texts], result.tokens, result.calls)


class EarlierModelsTest(unittest.TestCase):
    TARGETS = {ME: EmbedTarget(NOW.id, "my-key")}

    def setUp(self):
        self.sink = metrics.MemorySink()
        metrics.set_sink(self.sink, strict=True)
        self.addCleanup(metrics.set_sink, metrics.NullSink())
        self.vendor, self.usage = Vendor(), []
        self.text, self.vectors, self.records = MemoryText(), MemoryVectors(), MemoryRecords()
        self.keys = {"before": "my-earlier-key"}
        self.rag = Rag(RagConfig(), text=self.text, vectors=self.vectors, records=self.records,
                       vendors={"now": self.vendor, "before": self.vendor}, registry=StaticRegistry([NOW, SIBLING, BEFORE]),
                       may_embed=embed_everything, on_usage=lambda *a: self.usage.append((a[0], a[1].id)))

    def add(self, key, text=UNLIKE, partition=ME, kind="memory", parent=None, in_text=True, **cosines):
        doc = Doc(partition, kind, key, text, parent=parent)
        if in_text:
            self.text.put(doc, [Chunk(0, text)])
        self.records.put(doc)
        for name, cosine in cosines.items():
            spec = {"now": NOW, "sibling": SIBLING, "before": BEFORE}[name]
            self.vectors.upsert(partition, kind, spec, [VectorRow(key, 0, at(cosine), text=text, parent=parent)])

    def earlier(self, partition, spec):
        self.assertEqual(partition, ME)
        key = self.keys.get(spec.vendor)
        return EmbedTarget(spec.id, key) if key else None

    def search(self, query=QUERY, earlier="default", targets=None, **kw):
        return self.rag.search([ME], query, targets=self.TARGETS if targets is None else targets,
                               earlier=self.earlier if earlier == "default" else earlier, **kw)

    def found(self, result):
        return [(item.key, item.match) for item in result.items]

    def test_items_of_the_earlier_model_are_found_by_meaning_until_they_are_embedded_again(self):
        self.add("new", now=0.9)
        self.add("old", before=0.8)
        self.assertEqual(self.found(self.search()), [("new", MATCH_SEMANTIC), ("old", MATCH_SEMANTIC)])
        self.assertEqual(self.vendor.asked, [(NOW.id, "my-key"), (BEFORE.id, "my-earlier-key")])
        self.assertEqual(self.usage, [(ME, NOW.id), (ME, BEFORE.id)])
        self.vectors.delete(ME, model=BEFORE.id)
        self.vectors.upsert(ME, "memory", NOW, [VectorRow("old", 0, at(0.7))])
        self.vendor.asked.clear()
        self.assertEqual(self.found(self.search()), [("new", MATCH_SEMANTIC), ("old", MATCH_SEMANTIC)])
        self.assertEqual(self.vendor.asked, [(NOW.id, "my-key")])

    def test_models_of_one_family_are_searched_with_one_vector(self):
        self.add("large", now=0.9)
        self.add("small", sibling=0.8)
        self.assertEqual([key for key, _ in self.found(self.search())], ["large", "small"])
        self.assertEqual(self.vendor.asked, [(NOW.id, "my-key")])

    def test_two_earlier_models_of_one_family_cost_one_vector_too(self):
        self.keys["now"] = "my-key"
        self.add("large", now=0.9)
        self.add("small", sibling=0.95)
        self.add("one", before=0.9)
        result = self.search(targets={ME: EmbedTarget(BEFORE.id, "my-earlier-key")})
        self.assertEqual({key for key, _ in self.found(result)}, {"large", "small", "one"})
        self.assertEqual(len(self.vendor.asked), 2)

    def test_each_family_has_the_floor_of_the_model_the_question_is_embedded_with(self):
        self.add("now-over", now=0.61)
        self.add("now-under", now=0.59)
        self.add("before-over", before=0.31)
        self.add("before-under", before=0.29)
        self.assertEqual([key for key, _ in self.found(self.search())], ["now-over", "before-over"])

    def test_the_lists_are_put_together_by_rank_and_an_item_in_both_counts_once(self):
        self.add("a", now=0.8)
        self.add("b", now=0.7, before=0.99)
        self.add("c", before=0.98)
        result = self.search()
        self.assertEqual([key for key, _ in self.found(result)], ["a", "b", "c"])
        self.assertEqual([round(hit.score, 6) for hit in result.hits], [round(1 / (60 + n), 6) for n in (1, 2, 3)])

    def test_words_and_an_earlier_model_together_are_both(self):
        self.add("old", text="the blood pressure plan", before=0.8)
        self.assertEqual(self.found(self.search()), [("old", MATCH_BOTH)])

    def test_without_a_key_for_the_earlier_model_its_items_are_found_by_words_and_it_is_counted(self):
        self.keys.clear()
        self.add("new", now=0.9)
        self.add("old-meaning", before=0.99)
        self.add("old-words", text="the blood pressure plan", before=0.99)
        result = self.search()
        self.assertEqual(dict(self.found(result)), {"new": MATCH_SEMANTIC, "old-words": MATCH_KEYWORD})
        self.assertEqual((result.mode, result.part_failed), (MODE_HYBRID, False))
        self.assertEqual(self.sink.total(metrics.SEARCH_MODELS_SKIPPED, model=BEFORE.id, code="no_key"), 1)
        self.assertEqual(self.vendor.asked, [(NOW.id, "my-key")])

    def test_a_model_the_registry_does_not_know_is_counted_without_its_name(self):
        strange = ModelSpec(id="typed/by a customer", vendor="typed", name="x", dims=4, max_tokens=1)
        self.add("new", now=0.9)
        self.vectors.upsert(ME, "memory", strange, [VectorRow("odd", 0, at(1.0))])
        result = self.search()
        self.assertEqual(([key for key, _ in self.found(result)], result.part_failed), (["new"], True))
        self.assertEqual([dict(labels) for (name, labels) in self.sink.counts if name == metrics.SEARCH_MODELS_SKIPPED],
                         [{"model": "", "code": "unknown_model"}])

    def test_a_local_model_that_was_removed_cannot_be_asked_which_is_no_failure(self):
        gone = ModelSpec(id="a-removed-model", vendor="onnx", name="a-removed-model", dims=4, max_tokens=1)
        self.vectors.upsert(ME, "memory", gone, [VectorRow("odd", 0, at(1.0))])
        result = self.search()
        self.assertEqual((self.found(result), result.part_failed), ([], False))
        self.assertEqual([dict(labels) for (name, labels) in self.sink.counts if name == metrics.SEARCH_MODELS_SKIPPED],
                         [{"model": "", "code": "not_installed"}])

    def test_a_failure_of_the_earlier_model_takes_nothing_from_the_present_one(self):
        self.add("new", now=0.9)
        self.add("old", before=0.8)

        def raises(partition, spec):
            raise RuntimeError("the key cannot be read")

        class Down(MemoryVectors):
            def models(inner, *a, **kw):
                raise ConnectionError("away")

        with self.assertLogs("encoding_library.core.search.hybrid", level="WARNING") as logged:
            result = self.search(earlier=raises)
            self.assertEqual(([key for key, _ in self.found(result)], result.part_failed), (["new"], True))
            down = Down()
            down._rows = self.vectors._rows
            self.rag.vectors = down
            result = self.search()
            self.assertEqual(([key for key, _ in self.found(result)], result.part_failed), (["new"], True))
        self.assertNotIn("cannot be read", " ".join(logged.output))

    def test_a_search_of_the_earlier_model_that_fails_is_said(self):
        self.add("old", before=0.8)
        ask = self.vectors.search

        def search(partitions, spec, vector, **kw):
            if spec.id == BEFORE.id:
                raise ConnectionError("away")
            return ask(partitions, spec, vector, **kw)

        with patch.object(self.vectors, "search", search), self.assertLogs("encoding_library.core.search.hybrid", level="WARNING"):
            result = self.search()
        self.assertEqual((self.found(result), result.mode, result.part_failed), ([], MODE_HYBRID, True))
        self.assertFalse(self.search().part_failed)

    def test_without_earlier_only_the_present_model_is_asked(self):
        self.add("new", now=0.9)
        self.add("old", before=0.8)
        self.assertEqual([key for key, _ in self.found(self.search(earlier=None))], ["new"])

    def test_nothing_is_looked_for_where_the_account_has_no_target(self):
        self.add("old", text="the blood pressure plan", before=0.8)
        result = self.search(targets={})
        self.assertEqual((self.found(result), result.mode), ([("old", MATCH_KEYWORD)], MODE_KEYWORD_ONLY))
        self.assertEqual(self.vendor.asked, [])

    # --- other customers ---------------------------------------------------------
    def test_another_customers_earlier_model_is_neither_paid_for_nor_found(self):
        self.add("new", now=0.9)
        self.add("theirs", partition=OTHER, before=0.99)
        self.assertEqual([key for key, _ in self.found(self.search())], ["new"])
        self.assertEqual(self.vendor.asked, [(NOW.id, "my-key")])

    def test_a_granted_item_is_found_by_its_words_whatever_model_its_owner_embeds_with(self):
        self.add("shared", partition=OTHER, before=0.9, now=0.9)
        self.add("worded", QUERY, partition=OTHER, before=0.9, now=0.9)
        self.add("private", QUERY, partition=OTHER, before=0.99, now=0.99)
        result = self.search(grants={OTHER: [("memory", "shared"), ("memory", "worded")]})
        self.assertEqual(self.found(result), [("worded", MATCH_KEYWORD)])
        self.assertEqual(self.vendor.asked, [(NOW.id, "my-key")])

    # --- vectors the host has ------------------------------------------------------
    def test_no_vendor_is_asked_for_a_query_the_host_has_embedded(self):
        self.add("new", now=0.9)
        self.add("small", sibling=0.8)
        self.add("old", before=0.8)
        nothing = {ME: EmbedTarget(NOW.id)}
        for embedded, expected in (({NOW.id: at(1.0), BEFORE.id: at(1.0)}, {"new", "small", "old"}),
                                   ({SIBLING.id: at(1.0)}, None)):
            with self.subTest(models=sorted(embedded)):
                self.vendor.asked.clear()
                result = self.search(targets=nothing, embedded=embedded, policy=search_policy(self.rag.config, floor=0.5),
                                     earlier=lambda partition, spec: EmbedTarget(spec.id))
                if expected is not None:
                    self.assertEqual({key for key, _ in self.found(result)}, expected)
                    self.assertEqual(self.vendor.asked, [])
                else:
                    self.assertNotIn(NOW.id, [model for model, _ in self.vendor.asked])

    # --- one result per parent -----------------------------------------------------
    def test_one_result_per_parent_is_its_best_item_the_record_store_shows(self):
        for key, parent, cosine in (("m1", "chat-1", 0.95), ("m2", "chat-1", 0.9), ("m3", "chat-2", 0.8), ("m4", None, 0.7),
                                    ("m5", None, 0.65)):
            self.add(key, kind="conversation", parent=parent, now=cosine)
        policy = search_policy(self.rag.config, granularity="parent")
        self.assertEqual([key for key, _ in self.found(self.search(policy=policy))], ["m1", "m3", "m4", "m5"])
        self.assertEqual([key for key, _ in self.found(self.search(policy=policy, top_n=2))], ["m1", "m3"])
        self.records.hidden.add((ME, "conversation", "m1"))
        self.assertEqual([key for key, _ in self.found(self.search(policy=policy))], ["m2", "m3", "m4", "m5"])

    def test_recall_reports_the_similarities_of_each_model_under_its_name(self):
        self.add("new", now=0.2)
        self.add("old", before=0.1)
        self.search(policy=recall_policy(self.rag.config))
        self.assertEqual({dict(labels)["model"] for (name, labels) in self.sink.observations if name == metrics.RECALL_SCORE},
                         {"large", "one"})


if __name__ == "__main__":
    unittest.main()
