"""A pasted message as a query: the hosted vendors get what the model reads of
it, so the search keeps its semantic half."""
import random
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

from encoding_library.adapters._hosted import QUERY_RECUT  # noqa: E402
from encoding_library.adapters.memory import MemoryText, MemoryVectors  # noqa: E402
from encoding_library.adapters.openai import OpenAIVendor  # noqa: E402
from encoding_library.adapters.voyage import VoyageVendor  # noqa: E402
from encoding_library.core import (  # noqa: E402
    Doc, EmbedTarget, ModelSpec, Rag, RagConfig, StaticRegistry, VectorRow, embed_everything,
)
from encoding_library.core import metrics  # noqa: E402
from encoding_library.core.embed.calls import cut_to, token_bound  # noqa: E402
from encoding_library.core.embed.protocol import INPUT_QUERY, EmbeddingError  # noqa: E402
from encoding_library.core.net.transport import HttpResponse  # noqa: E402
from encoding_library.core.types import MATCH_SEMANTIC, MODE_HYBRID, Chunk  # noqa: E402
from test_vendor_adapters import FakeTransport, VoyageContextualTest, embeddings_answer  # noqa: E402

OPENAI = ModelSpec(id="openai/text-embedding-3-small", vendor="openai", name="text-embedding-3-small", dims=8, max_tokens=8191)
VOYAGE = ModelSpec(id="voyage/voyage-4-large", vendor="voyage", name="voyage-4-large", dims=8, max_tokens=32_000)
CONTEXTUAL = VoyageContextualTest.SPEC
PASTE = " ".join(f"word{n}" for n in range(60_000))


def words(text: str) -> int:
    return len(text.split())


def refusing(limit: int, answer=embeddings_answer):
    """A vendor that counts words and refuses an input over `limit`, as OpenAI does."""
    def step(sent):
        inputs = sent.json.get("input") or [text for document in sent.json["inputs"] for text in document]
        if any(words(text) > limit for text in inputs):
            return HttpResponse(400, b'{"error": {"message": "maximum context length"}}')
        return answer(sent)

    return step


class LongQueryTest(unittest.TestCase):
    CASES = ((OpenAIVendor, OPENAI, embeddings_answer), (VoyageVendor, VOYAGE, embeddings_answer),
             (VoyageVendor, CONTEXTUAL, VoyageContextualTest.answer))

    def setUp(self):
        self.sink = metrics.MemorySink()
        metrics.set_sink(self.sink, strict=True)
        self.addCleanup(metrics.set_sink, metrics.NullSink())

    def embed(self, vendor_class, spec, answer, text=PASTE, *, limit=None, tokens=words, **kwargs):
        transport = FakeTransport(*[refusing(limit or spec.max_tokens, answer)] * 5)
        try:
            result = vendor_class(transport, backoff=0, tokens=tokens).embed([text], spec=spec, key="k", **kwargs)
        except EmbeddingError as e:
            result = e
        sent = [s.json["input"][0] if "input" in s.json else s.json["inputs"][0][0] for s in transport.sent]
        return result, sent

    def test_a_query_over_the_window_is_sent_cut_to_it(self):
        for vendor_class, spec, answer in self.CASES:
            with self.subTest(model=spec.id):
                result, (sent,) = self.embed(vendor_class, spec, answer, input_type=INPUT_QUERY)
                self.assertEqual(len(result.vectors), 1)
                self.assertTrue(PASTE.startswith(sent))
                self.assertLessEqual(words(sent), spec.max_tokens)
                self.assertGreater(words(sent), 0.97 * spec.max_tokens)
        self.assertEqual(self.sink.total(metrics.ADAPTER_ERRORS), 0)

    def test_a_document_over_the_window_is_never_cut(self):
        for vendor_class, spec, answer in self.CASES:
            with self.subTest(model=spec.id):
                result, sent = self.embed(vendor_class, spec, answer)
                self.assertEqual((getattr(result, "code", None), sent), ("bad_request", [PASTE]))

    def test_a_query_the_estimate_counted_short_is_cut_by_the_byte_bound_and_sent_once_more(self):
        for vendor_class, spec, answer in self.CASES:
            with self.subTest(model=spec.id):
                before = self.sink.total(metrics.ADAPTER_ERRORS, code=QUERY_RECUT)
                result, sent = self.embed(vendor_class, spec, answer, tokens=lambda t: words(t) // 2, input_type=INPUT_QUERY)
                self.assertEqual((len(result.vectors), len(sent)), (1, 2))
                self.assertLessEqual(token_bound(sent[1]), spec.max_tokens)
                self.assertTrue(PASTE.startswith(sent[1]))
                self.assertEqual(self.sink.total(metrics.ADAPTER_ERRORS, code=QUERY_RECUT), before + 1)

    def test_a_query_refused_for_another_reason_is_not_sent_a_third_time(self):
        for vendor_class, spec, answer in self.CASES:
            with self.subTest(model=spec.id):
                result, sent = self.embed(vendor_class, spec, answer, limit=1, input_type=INPUT_QUERY)
                self.assertEqual((result.code, len(sent)), ("bad_request", 2))
                result, sent = self.embed(vendor_class, spec, answer, "two words", limit=1, input_type=INPUT_QUERY)
                self.assertEqual((result.code, sent), ("bad_request", ["two words"]))

    def test_an_ordinary_query_is_not_counted(self):
        def never(text):
            raise AssertionError("counted")

        for vendor_class, spec, answer in self.CASES:
            _, sent = self.embed(vendor_class, spec, answer, "what did we decide", tokens=never, input_type=INPUT_QUERY)
            self.assertEqual(sent, ["what did we decide"])

    def test_a_search_with_a_pasted_message_keeps_its_semantic_half(self):
        transport = FakeTransport(*[refusing(OPENAI.max_tokens)] * 5)
        vendor = OpenAIVendor(transport, backoff=0, tokens=words)
        text, vectors = MemoryText(), MemoryVectors()
        rag = Rag(RagConfig(floor=0.0), text=text, vectors=vectors, vendors={"openai": vendor},
                  registry=StaticRegistry([OPENAI]), may_embed=embed_everything)
        text.put(Doc("p", "memory", "n", "nothing in common"), [Chunk(0, "nothing in common")])
        vectors.upsert("p", "memory", OPENAI, [VectorRow("n", 0, [1.0] * OPENAI.dims)])
        result = rag.search(["p"], PASTE, targets={"p": EmbedTarget(OPENAI.id, "k")})
        self.assertEqual((result.mode, [(i.key, i.match) for i in result.items]), (MODE_HYBRID, [("n", MATCH_SEMANTIC)]))


class CutToTest(unittest.TestCase):
    def test_what_fits_is_the_text_itself(self):
        for text in ("", "short", "日本語" * 5):
            self.assertIs(cut_to(text, 100), text)
        self.assertIs(cut_to("a b c " * 100, 300, tokens=words), cut_to("a b c " * 100, 300, tokens=words))

    def test_the_cut_is_a_start_that_fits_and_wastes_little(self):
        rng = random.Random(5)
        alphabet = "ab cd ef日é🎉\n "
        for window in (17, 40, 500, 8191):
            text = "".join(rng.choice(alphabet) for _ in range(40_000))
            for tokens in (token_bound, lambda t: len(t) // 3):
                found = cut_to(text, window, tokens=tokens)
                self.assertTrue(text.startswith(found))
                self.assertLessEqual(tokens(found), window)
                longer = text[:max(len(found) + 2, int(len(found) * 1.04))]
                self.assertTrue(tokens(longer) > window or longer == text, (window, len(found)))

    def test_a_very_long_text_is_not_counted_whole(self):
        seen = []

        def count(text):
            seen.append(len(text))
            return words(text)

        found = cut_to("word " * 2_000_000, 1000, tokens=count)
        self.assertLessEqual(words(found), 1000)
        self.assertLessEqual(max(seen), 2 * len(found) + 2)
        self.assertLess(len(seen), 20)


if __name__ == "__main__":
    unittest.main()
