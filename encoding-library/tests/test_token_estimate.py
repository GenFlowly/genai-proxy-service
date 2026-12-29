"""core.embed.estimate.TokenEstimate: near enough to keep 25 chunks of prose in
one contextual call, never over the byte bound, never an error."""
import json
import math
import tempfile
import threading
import unittest
from unittest import mock

from conformance.fake_batch_vendor import FakeVoyageBatches

from encoding_library.adapters.voyage import VoyageVendor
from encoding_library.adapters.voyage_batch import VoyageBatch
from encoding_library.core import metrics
from encoding_library.core.chunk import recursive
from encoding_library.core.embed.calls import INPUT_OVERHEAD_TOKENS, token_bound
from encoding_library.core.embed.estimate import MARGIN, TokenEstimate
from encoding_library.core.embed.protocol import BatchInput
from encoding_library.core.net.transport import HttpResponse
from encoding_library.core.registry import ModelSpec

SPEC = ModelSpec(id="voyage/voyage-context-4", vendor="voyage", name="voyage-context-4", dims=4, max_tokens=32_000,
                 contextual=True)
PROSE = ("The patient was seen on Monday for a follow-up after the surgery, and she reports that the pain has eased. "
         "Her blood pressure was 128 over 82, which is in the range we agreed on, so the dose stays as it is. "
         "We talked about the exercises, the diet and the walk she takes every morning with her neighbour. "
         "She asked whether the swelling is normal; it is, and it should be gone within three weeks. "
         "The next appointment is in June, and the results of the blood test will be sent to her before then. ")


class Words:
    """An encoding with a token per word."""

    def encode_ordinary(self, text):
        return text.split()


class EstimateTest(unittest.TestCase):
    def setUp(self):
        self.sink = metrics.MemorySink()
        metrics.set_sink(self.sink, strict=True)
        self.addCleanup(metrics.set_sink, metrics.NullSink())

    def errors(self, **labels) -> float:
        return self.sink.total(metrics.ADAPTER_ERRORS, adapter="token_estimate", **labels)

    def test_it_is_the_chunkers_count_with_a_margin_and_one_for_each_digit(self):
        with mock.patch.object(recursive, "encoding", return_value=Words()) as load:
            count = TokenEstimate("/models/gpt2")
            self.assertEqual(count("alpha beta gamma delta epsilon"), 6 + INPUT_OVERHEAD_TOKENS)
            self.assertEqual(count("alpha beta gamma delta 12.75"), 6 + 4 + INPUT_OVERHEAD_TOKENS)
            self.assertEqual(count("alpha beta"), math.ceil(2 * MARGIN) + INPUT_OVERHEAD_TOKENS)
        load.assert_called_once_with("gpt2", "/models/gpt2")
        self.assertEqual(self.errors(), 0)

    def test_it_is_never_over_the_byte_bound(self):
        with mock.patch.object(recursive, "encoding", return_value=Words()):
            for text in ("1234567890", "1 2 3", "a", " ", ""):
                with self.subTest(text=text):
                    self.assertLessEqual(TokenEstimate()(text), token_bound(text))

    def test_without_the_encoding_it_is_the_byte_bound_and_that_is_counted_once(self):
        failures = {"not_exported": recursive.EncodingUnavailable("not_exported", "gpt2"),
                    "ImportError": ImportError("no tiktoken"), "ConnectionError": ConnectionError("no network")}
        for code, failure in failures.items():
            with self.subTest(code=code), mock.patch.object(recursive, "encoding", side_effect=failure) as load:
                count = TokenEstimate()
                threads = [threading.Thread(target=count, args=("text",)) for _ in range(8)]
                for thread in threads:
                    thread.start()
                for thread in threads:
                    thread.join()
                for text in ("alpha beta", "12", ""):
                    self.assertEqual(count(text), token_bound(text))
                self.assertEqual((self.errors(operation="load", code=code), load.call_count), (1, 1))

    def test_an_empty_folder_is_no_error(self):
        with tempfile.TemporaryDirectory() as folder:
            self.assertEqual(TokenEstimate(folder)("alpha beta"), token_bound("alpha beta"))
        self.assertEqual(self.errors(operation="load", code="not_exported"), 1)

    def test_a_text_the_encoding_cannot_take_is_counted_by_its_bytes_and_the_next_one_is_not(self):
        encoding = mock.Mock(encode_ordinary=mock.Mock(side_effect=[ValueError("no"), ["a"]]))
        with mock.patch.object(recursive, "encoding", return_value=encoding):
            count = TokenEstimate()
            self.assertEqual(count("alpha beta"), token_bound("alpha beta"))
            self.assertEqual(count("alpha beta"), 2 + INPUT_OVERHEAD_TOKENS)
        self.assertEqual(self.errors(operation="count", code="ValueError"), 1)

    def test_both_adapters_estimate_unless_told_otherwise(self):
        for adapter in (VoyageVendor(None), VoyageBatch(None)):
            self.assertIsInstance(adapter._tokens, TokenEstimate)
            self.assertIs(type(adapter)(None, tokens=token_bound)._tokens, token_bound)


class WindowOfProseTest(unittest.TestCase):
    """With the real encoding: 25 chunks of the chunker's 1,000 tokens."""

    @classmethod
    def setUpClass(cls):
        try:
            cls.encoding = recursive.encoding()
        except Exception as e:
            raise unittest.SkipTest(f"tiktoken's gpt2 encoding is not here (no network and no tiktoken cache): "
                                    f"{type(e).__name__}") from None
        cls.chunk = cls.encoding.decode(cls.encoding.encode_ordinary(PROSE * 20)[:1000])

    def windows(self, tokens, chunks) -> tuple[list, list]:
        sent = []

        class Transport:
            def request(self, vendor, method, path, *, json=None, **ignored):
                sent.extend(json["inputs"])
                data = [{"index": i, "data": [{"index": n, "embedding": [1.0] * 4} for n in range(len(window))]}
                        for i, window in enumerate(json["inputs"])]
                return HttpResponse(200, _dump({"data": data}))

        VoyageVendor(Transport(), tokens=tokens).embed(chunks, spec=SPEC, key="k", groups=[len(chunks)])
        server = FakeVoyageBatches(dims=4, key="k")
        job = VoyageBatch(server, tokens=tokens).submit([BatchInput(str(n), text, "doc") for n, text in enumerate(chunks)],
                                                        spec=SPEC, key="k", job_id="job-1")
        return sent, [line["body"]["inputs"][0] for line in server.lines(job.extra["batch_id"])]

    def test_25_chunks_of_1000_tokens_of_prose_are_one_window(self):
        self.assertEqual(len(self.encoding.encode_ordinary(self.chunk)), 1000)
        self.assertGreater(25 * token_bound(self.chunk), 32_000)
        with tempfile.TemporaryDirectory() as folder:
            recursive.export_encoding(folder)
            for name, tokens in (("tiktoken's own", TokenEstimate()), ("a folder", TokenEstimate(folder))):
                with self.subTest(name):
                    chunks = [self.chunk] * 60
                    sync, batch = self.windows(tokens, chunks)
                    self.assertEqual([len(window) for window in sync], [25, 25, 10])
                    self.assertEqual(sync, batch)

    def test_chunks_that_would_not_fit_are_cut_earlier(self):
        numbers = self.encoding.decode(self.encoding.encode_ordinary("4.52, 118.07, 6.3, " * 400)[:1000])
        sync, batch = self.windows(TokenEstimate(), [numbers] * 25)
        self.assertGreater(len(sync), 1)
        self.assertEqual(sync, batch)
        self.assertEqual(sum(map(len, sync)), 25)


def _dump(body) -> bytes:
    return json.dumps(body).encode("utf-8")


if __name__ == "__main__":
    unittest.main()
