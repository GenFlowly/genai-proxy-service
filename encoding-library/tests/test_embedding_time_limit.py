"""timeout_seconds of the hosted embedding clients: a request to the vendor has
it with all its tries, and a client without one is the client it always was."""
import unittest
from types import SimpleNamespace
from unittest import mock

import voyageai

from encoding_library.utils import embedding_utils, retry, vendor_keys
from encoding_library.utils.embedding_utils import create_embeddings, get_embedding_model, get_embedding_model_for_customer

OPENAI = ("openai", "text-embedding-3-small")
VOYAGE = ("voyage", "voyage-3.5")
CONTEXT = ("voyage", "voyage-context-3")


class Refused(Exception):
    status_code = 429


class TimeLimitTest(unittest.TestCase):
    def setUp(self):
        embedding_utils._client_cache.clear()
        self.addCleanup(embedding_utils._client_cache.clear)
        self.now = 1000.0
        self.asked = []
        self.answers = []
        clock = SimpleNamespace(monotonic=lambda: self.now, sleep=self.pass_time)
        for patch in (mock.patch.object(embedding_utils, "time", clock), mock.patch.object(retry, "time", clock),
                      mock.patch.object(retry.random, "uniform", lambda low, high: high),
                      mock.patch.object(embedding_utils, "_attach_voyage_tokenizer"),
                      mock.patch("voyageai.Client.tokenize", lambda client, texts, model: [[1] for _ in texts]),
                      # Its word list is downloaded on first use.
                      mock.patch("tiktoken.encoding_for_model", lambda name: SimpleNamespace(
                          encode=lambda text, **options: [1], encode_ordinary=lambda text: [1])),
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
        return SimpleNamespace(data=[SimpleNamespace(embedding=[1.0])], usage=SimpleNamespace(total_tokens=1))

    def contextual(self, url, *, timeout, **request):
        self.ask(timeout)
        body = {"data": [{"index": 0, "data": [{"index": 0, "embedding": [1.0]}]}], "usage": {"total_tokens": 1}}
        return SimpleNamespace(raise_for_status=lambda: None, json=lambda: body)

    def encoder(self, model, seconds):
        encoder = get_embedding_model(*model, api_key="k", timeout_seconds=seconds)
        if model is OPENAI:
            def create(**request):
                self.ask(request.get("timeout"))
                return {"data": [{"embedding": [1.0]}]}

            encoder.client = SimpleNamespace(create=create)
        return encoder

    def test_the_tries_share_the_limit(self):
        for model in (OPENAI, VOYAGE, CONTEXT):
            with self.subTest(model=model):
                self.asked, self.answers = [], [2.0, 1.0]
                self.assertEqual([c["vector"] for c in create_embeddings(["q"], self.encoder(model, 10))], [[1.0]])
                # Between the tries: half a second, then one.
                self.assertEqual([round(seconds, 6) for seconds in self.asked], [10.0, 7.5, 5.5])

    def test_no_try_begins_after_it(self):
        for model in (OPENAI, VOYAGE, CONTEXT):
            with self.subTest(model=model):
                self.asked, self.answers, began = [], [2.8, 1.0], self.now
                with self.assertRaises(Refused):
                    create_embeddings(["q"], self.encoder(model, 3))
                self.assertEqual(self.asked, [3.0])
                self.assertLessEqual(self.now - began, 3)

    def test_without_it_each_try_has_the_clients_own_limit(self):
        for model, own in ((OPENAI, None), (VOYAGE, None), (CONTEXT, 300)):
            with self.subTest(model=model):
                self.asked, self.answers = [], [200.0, 200.0]
                create_embeddings(["q"], self.encoder(model, None))
                self.assertEqual(self.asked, [own] * 3)

    def test_the_sdk_is_given_it_and_repeats_nothing_itself(self):
        limited = get_embedding_model(*OPENAI, api_key="k", timeout_seconds=4)
        self.assertEqual((limited.client._client.timeout, limited.client._client.max_retries), (4, 0))
        self.assertEqual((limited.async_client._client.timeout, limited.async_client._client.max_retries), (4, 0))
        usual = get_embedding_model(*OPENAI, api_key="k")
        self.assertEqual((usual.request_timeout, usual.max_retries), (None, 2))

    def test_a_single_query_has_it_too(self):
        for model in (VOYAGE, CONTEXT):
            with self.subTest(model=model):
                self.asked = []
                self.assertEqual(self.encoder(model, 4).embed_query("q"), [1.0])
                self.assertEqual(self.asked, [4])
        self.assertIsInstance(get_embedding_model(*VOYAGE, api_key="k", timeout_seconds=4)._aclient, voyageai.AsyncClient)

    def test_clients_are_kept_apart_by_it(self):
        for model in (OPENAI, VOYAGE, CONTEXT):
            with self.subTest(model=model):
                usual, short, longer = (get_embedding_model(*model, api_key="k", timeout_seconds=s) for s in (None, 2, 9))
                self.assertEqual(len({id(usual), id(short), id(longer)}), 3)
                self.assertIs(get_embedding_model(*model, api_key="k"), usual)
                self.assertIs(get_embedding_model(*model, api_key="k", timeout_seconds=2), short)

    def test_a_customers_client_is_given_it(self):
        with mock.patch.object(vendor_keys, "resolve_embedding_key", return_value=vendor_keys.EmbeddingKey("k")):
            self.assertEqual(get_embedding_model_for_customer("c", *CONTEXT, timeout_seconds=6).timeout_seconds, 6)
            self.assertIsNone(get_embedding_model_for_customer("c", *CONTEXT).timeout_seconds)


if __name__ == "__main__":
    unittest.main()
