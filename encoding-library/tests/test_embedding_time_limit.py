"""create_embeddings within core.net.time_limit: a request to the vendor has what
is left of it with all its tries, on the one client of its key and model. A call
without one is the call it always was."""
import math
import unittest
from types import SimpleNamespace
from unittest import mock

from encoding_library.core.embed.calls import token_bound
from encoding_library.core.net.time_limit import OutOfTime, time_limit
from encoding_library.utils import embedding_utils, retry
from encoding_library.utils.embedding_utils import create_embeddings, get_embedding_model

OPENAI = ("openai", "text-embedding-3-small")
VOYAGE = ("voyage", "voyage-3.5")
CONTEXT = ("voyage", "voyage-context-3")


class Refused(Exception):
    status_code = 429


class TimeLimitTest(unittest.TestCase):
    def setUp(self):
        for cache in (embedding_utils._client_cache, embedding_utils._tokenizers, embedding_utils._no_tokenizer_until):
            cache.clear()
            self.addCleanup(cache.clear)
        self.now = 1000.0
        self.asked = []
        self.answers = []
        self.sdks_tries = set()
        self.loaded = []
        clock = SimpleNamespace(monotonic=lambda: self.now, sleep=self.pass_time)
        test = self

        def openai(embeddings, **request):
            test.sdks_tries.add(embeddings._client.max_retries)
            timeout = embeddings._client.timeout
            test.ask(timeout if isinstance(timeout, float) else None)
            return {"data": [{"embedding": [1.0]}]}

        def load(identifier, **_):
            self.loaded.append(identifier)
            return SimpleNamespace(no_truncation=lambda: None, encode_batch=lambda texts: [[0]] * len(texts))

        for patch in (mock.patch.object(embedding_utils, "time", clock), mock.patch.object(retry, "time", clock),
                      mock.patch.object(retry.random, "uniform", lambda low, high: high),
                      mock.patch("tokenizers.Tokenizer.from_pretrained", load),
                      # Its word list is downloaded on first use.
                      mock.patch("tiktoken.encoding_for_model", lambda name: SimpleNamespace(
                          encode=lambda text, **options: [1], encode_ordinary=lambda text: [1])),
                      mock.patch("openai.resources.embeddings.Embeddings.create", openai),
                      mock.patch("voyageai.Embedding.create", self.voyage),
                      mock.patch("requests.post", self.contextual)):
            patch.start()
            self.addCleanup(patch.stop)

    def pass_time(self, seconds):
        self.now += seconds

    def ask(self, seconds):
        """A vendor that takes the next of `answers` seconds and refuses, and answers once they are used up."""
        self.asked.append(seconds)
        if self.answers:
            self.pass_time(self.answers.pop(0))
            raise Refused("busy")

    def voyage(self, *, request_timeout, **request):
        self.ask(request_timeout)
        self.batches = getattr(self, "batches", []) + [len(request["input"])]
        return SimpleNamespace(data=[SimpleNamespace(embedding=[1.0]) for _ in request["input"]], usage=SimpleNamespace(total_tokens=1))

    def contextual(self, url, *, timeout, **request):
        self.ask(timeout)
        body = {"data": [{"index": 0, "data": [{"index": 0, "embedding": [1.0]}]}], "usage": {"total_tokens": 1}}
        return SimpleNamespace(raise_for_status=lambda: None, json=lambda: body)

    def embed(self, model, seconds=math.inf, texts=("q",), key="k"):
        end = self.now + seconds
        with time_limit(lambda: end - self.now):
            return [row["vector"] for row in create_embeddings(list(texts), get_embedding_model(*model, api_key=key))]

    def test_the_tries_share_the_limit(self):
        for model in (OPENAI, VOYAGE, CONTEXT):
            with self.subTest(model=model):
                self.asked, self.answers = [], [2.0, 1.0]
                self.assertEqual(self.embed(model, 10), [[1.0]])
                # Between the tries: half a second, then one.
                self.assertEqual([round(seconds, 6) for seconds in self.asked], [10.0, 7.5, 5.5])

    def test_no_try_begins_after_it(self):
        for model in (OPENAI, VOYAGE, CONTEXT):
            with self.subTest(model=model):
                self.asked, self.answers, began = [], [2.8, 1.0], self.now
                with self.assertRaises(Refused):
                    self.embed(model, 3)
                self.assertEqual(self.asked, [3.0])
                self.assertLessEqual(self.now - began, 3)
                with self.assertRaises(OutOfTime):
                    self.embed(model, 0)
                self.assertEqual(len(self.asked), 1)

    def test_without_it_each_try_has_the_clients_own_limit(self):
        for model, own in ((OPENAI, None), (VOYAGE, None), (CONTEXT, 300)):
            with self.subTest(model=model):
                self.asked, self.answers = [], [200.0, 200.0]
                self.embed(model)
                self.assertEqual(self.asked, [own] * 3)

    def test_the_sdk_repeats_nothing_itself_within_it(self):
        self.embed(OPENAI, 4.0)
        self.assertEqual(self.sdks_tries, {0})
        self.embed(OPENAI)
        self.assertEqual(self.sdks_tries, {0, 2})

    def test_one_client_serves_every_limit(self):
        for model in (OPENAI, VOYAGE, CONTEXT):
            with self.subTest(model=model):
                embedding_utils._client_cache.clear()
                self.asked = []
                for seconds in (math.inf, 8.0, 20.0, 120.0, 19.5):
                    self.embed(model, seconds)
                self.assertEqual(self.asked[1:], [8.0, 20.0, 120.0, 19.5])
                self.assertEqual(len(embedding_utils._client_cache), 1)

    def test_a_question_needs_no_tokenizer(self):
        for seconds in (math.inf, 8.0):
            self.embed(VOYAGE, seconds)
        self.assertEqual(self.loaded, [])

    def test_within_it_no_tokenizer_is_downloaded_and_one_that_is_here_is_used(self):
        # Two of them are one batch by the tokenizer and two by their bytes.
        texts = ["x" * 200_000] * 2
        self.assertGreater(2 * token_bound(texts[0]), 320_000)
        self.embed(VOYAGE, 8.0, texts)
        self.assertEqual((self.loaded, self.batches), ([], [1, 1]))
        self.embed(VOYAGE, texts=texts)
        self.assertEqual((self.loaded, self.batches), (["voyageai/voyage-3.5"], [1, 1, 2]))
        self.embed(VOYAGE, 8.0, texts, key="another")
        self.assertEqual((len(self.loaded), self.batches), (1, [1, 1, 2, 2]))


if __name__ == "__main__":
    unittest.main()
