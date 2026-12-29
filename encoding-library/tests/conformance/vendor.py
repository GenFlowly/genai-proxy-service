"""What every core.embed.protocol.Vendor does, whatever model is behind it.

A subclass is a unittest.TestCase that also provides:

* make(): (vendor, spec, key) with which an embed call answers.
* make_unavailable(): (vendor, spec, key) with which none can be attempted now.

The texts are made of WORDS, which the smallest tokenizer of the tests knows.
"""
import itertools
import logging
import math
from dataclasses import replace

from encoding_library.core import metrics
from encoding_library.core.embed.protocol import (
    INPUT_DOCUMENT, INPUT_QUERY, EmbedderUnavailable, EmbeddingError,
)

from conformance.named import OverAnAdapter

WORDS = ("apple", "pear", "plum", "fig")
TEXTS = ("apple pear plum", "fig", "plum apple", "pear pear fig")


def cosine(a, b) -> float:
    return sum(x * y for x, y in zip(a, b)) / (math.sqrt(sum(x * x for x in a)) * math.sqrt(sum(y * y for y in b)))


class VendorConformance(OverAnAdapter):
    # Whether a spec that says `contextual` is embedded as one. A vendor that has no such model refuses it.
    contextual = False
    PLACES = 5

    def make(self):
        raise NotImplementedError

    def make_unavailable(self):
        raise NotImplementedError

    def made(self):
        return self.make()[0]

    def setUp(self):
        super().setUp()
        metrics.set_sink(metrics.MemorySink(), strict=True)
        self.addCleanup(metrics.set_sink, metrics.NullSink())
        self.vendor, self.spec, self.key = self.make()

    # --- helpers -------------------------------------------------------------
    def embed(self, texts, *, spec=None, **options):
        return self.vendor.embed(list(texts), spec=spec or self.spec, key=self.key, **options)

    def alone(self, text, *, spec=None, **options):
        (vector,) = self.embed([text], spec=spec, **options).vectors
        return vector

    def assert_same(self, found, expected):
        self.assertEqual(len(found), len(expected))
        for mine, theirs in zip(found, expected):
            self.assertAlmostEqual(cosine(mine, theirs), 1.0, places=self.PLACES)

    # --- the vectors -----------------------------------------------------------
    def test_every_text_has_a_unit_vector_of_the_specs_dimensions_in_the_order_given(self):
        result = self.embed(TEXTS)
        self.assertEqual([len(vector) for vector in result.vectors], [self.spec.dims] * len(TEXTS))
        for vector in result.vectors:
            self.assertAlmostEqual(math.sqrt(sum(x * x for x in vector)), 1.0, places=self.PLACES)
        self.assert_same(result.vectors, [self.alone(text) for text in TEXTS])
        self.assert_same(self.embed(TEXTS[::-1]).vectors, list(result.vectors)[::-1])
        self.assertLess(cosine(result.vectors[0], result.vectors[1]), 0.999)

    def test_no_texts_have_no_vectors(self):
        self.assertEqual(list(self.embed([]).vectors), [])

    def test_more_texts_than_a_call_takes_are_split_by_the_vendor(self):
        most = self.vendor.limits(self.spec).max_inputs
        self.assertGreaterEqual(most, 1)
        texts = [" ".join(words) for words in itertools.islice(itertools.product(WORDS, repeat=6), most + 3)]
        self.assertEqual(len(set(texts)), most + 3)
        vectors = self.embed(texts).vectors
        self.assertEqual(len(vectors), most + 3)
        for at in (0, most - 1, most, most + 2):
            self.assert_same([vectors[at]], [self.alone(texts[at])])

    def test_the_specs_prefix_of_the_input_type_is_applied(self):
        prefixed = replace(self.spec, document_prefix="plum ", query_prefix="fig ")
        self.assert_same([self.alone("apple", spec=prefixed), self.alone("apple", spec=prefixed, input_type=INPUT_DOCUMENT),
                          self.alone("apple", spec=prefixed, input_type=INPUT_QUERY)],
                         [self.alone("plum apple"), self.alone("plum apple"), self.alone("fig apple", input_type=INPUT_QUERY)])

    def test_what_a_call_used_is_counted(self):
        result = self.embed(TEXTS)
        self.assertGreaterEqual(result.calls, 1)
        if result.tokens is not None:
            self.assertGreaterEqual(result.tokens, len(TEXTS))

    # --- documents -------------------------------------------------------------
    def test_groups_change_nothing_for_a_model_that_is_not_contextual(self):
        self.assertFalse(self.spec.contextual)
        self.assert_same(self.embed(TEXTS, groups=[3, 1]).vectors, self.embed(TEXTS).vectors)

    def test_a_contextual_model_reads_a_documents_chunks_together_and_no_other_documents(self):
        spec = replace(self.spec, contextual=True)
        if not self.contextual:
            with self.assertRaises(EmbeddingError) as refused:
                self.embed(TEXTS, spec=spec, groups=[3, 1])
            self.assertEqual((refused.exception.code, refused.exception.retriable), ("unsupported_model", False))
            return
        together = self.embed(TEXTS, spec=spec, groups=[3, 1]).vectors
        self.assert_same(together[:3], self.embed(TEXTS[:3], spec=spec, groups=[3]).vectors)
        self.assert_same(together[3:], self.embed(TEXTS[3:], spec=spec, groups=[1]).vectors)
        apart = self.embed(TEXTS, spec=spec).vectors
        self.assert_same(apart, [self.alone(text, spec=spec) for text in TEXTS])
        self.assertLess(cosine(together[1], apart[1]), 0.999)

    # --- when it cannot --------------------------------------------------------
    def test_a_vendor_that_can_embed_says_so(self):
        self.assertIs(self.vendor.available(self.spec, self.key), True)

    def test_one_that_cannot_now_says_so_and_an_embed_is_a_coded_error(self):
        records: list[logging.LogRecord] = []

        class Keep(logging.Handler):
            def emit(self, record):
                records.append(record)

        handler = Keep(level=logging.DEBUG)
        logging.getLogger().addHandler(handler)
        self.addCleanup(logging.getLogger().removeHandler, handler)
        vendor, spec, key = self.make_unavailable()
        self.assertIs(vendor.available(spec, key), False)
        with self.assertRaises(EmbedderUnavailable) as raised:
            vendor.embed([TEXTS[0]], spec=spec, key=key)
        self.assertEqual((raised.exception.code, raised.exception.retriable), ("unavailable", True))
        self.assertNotIn(TEXTS[0], str(raised.exception))
        self.assertNotIn(TEXTS[0], "\n".join(record.getMessage() for record in records))

    # --- what the pipeline reads -------------------------------------------------
    def test_it_has_a_name_and_a_batch_embedder_or_none(self):
        self.assertEqual(self.vendor.name, self.spec.vendor)
        if self.vendor.batch is not None:
            self.assertTrue(callable(self.vendor.batch.submit))
