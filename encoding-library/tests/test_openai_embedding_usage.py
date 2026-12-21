"""OpenAI embedding calls are counted like Voyage ones: the customer's
rollup row, the FREE cap counters and, on a platform key, that key's usage.
OpenAI's tokens are counted with tiktoken the way langchain_openai's wrapper
splits and batches them, and a server records the call off the caller's
thread."""
import unittest
from decimal import Decimal
from unittest import mock

from langchain_openai import OpenAIEmbeddings

from encoding_library.utils import embedding_utils, paygo, usage_tracking


class _WordEncoding:
    """A tiktoken stand-in: one token per space-separated word."""

    def encode_ordinary(self, text):
        return text.split()

    def encode(self, text, **kwargs):
        return text.split()


def openai_encoder(**fields):
    return OpenAIEmbeddings(model="text-embedding-3-small", api_key="sk-test", **fields)


class Base(unittest.TestCase):
    def setUp(self):
        for patch in (
            mock.patch("tiktoken.encoding_for_model", return_value=_WordEncoding()),
            mock.patch.object(paygo, "PAYGO_ENABLED", True),
            mock.patch.object(usage_tracking, "_IN_LAMBDA", True),
            mock.patch.object(usage_tracking, "_today_iso", lambda: "2026-12-16"),
        ):
            patch.start()
        self.usage = mock.patch.object(usage_tracking, "customer_api_usage_table").start()
        self.keys = mock.patch.object(usage_tracking, "system_api_key_usage_table").start()
        self.price = mock.patch(
            "encoding_library.utils.embedding_pricing.get_embedding_cost_per_mtok", return_value=0.02).start()
        self.addCleanup(mock.patch.stopall)

    def writes(self, table):
        return {c.kwargs["Key"]["usageDate"]: c.kwargs for c in table.update_item.call_args_list}


class CountTests(Base):
    def test_tokens_are_what_the_wrapper_sends(self):
        tokens, requests = embedding_utils._openai_embedding_usage(openai_encoder(), ["one two three", "four five"])
        self.assertEqual((tokens, requests), (5, 1))

    def test_long_texts_are_cut_and_batched_like_the_wrapper(self):
        encoder = openai_encoder(embedding_ctx_length=2, chunk_size=2)
        # Pieces 2+1, 2, 1: four pieces, two per request.
        tokens, requests = embedding_utils._openai_embedding_usage(encoder, ["a b c", "d e", "f"])
        self.assertEqual((tokens, requests), (6, 2))

    def test_a_request_holds_at_most_the_token_limit(self):
        encoder = openai_encoder()
        with mock.patch("langchain_openai.embeddings.base.MAX_TOKENS_PER_REQUEST", 3):
            tokens, requests = embedding_utils._openai_embedding_usage(encoder, ["a b", "c d", "e f g h"])
        # [a b] then [c d] then the 4-token text alone (over the limit, sent anyway).
        self.assertEqual((tokens, requests), (8, 3))

    def test_without_the_length_check_texts_go_as_they_are(self):
        encoder = openai_encoder(check_embedding_ctx_length=False, chunk_size=2)
        self.assertEqual(embedding_utils._openai_embedding_usage(encoder, ["a b", "c", "d"]), (4, 2))

    def test_an_empty_text_costs_one_more_request(self):
        self.assertEqual(embedding_utils._openai_embedding_usage(openai_encoder(), ["a b", ""]), (2, 2))

    def test_no_tokenizer_records_requests_without_tokens(self):
        with mock.patch("tiktoken.encoding_for_model", side_effect=RuntimeError("offline")), \
                mock.patch("tiktoken.get_encoding", side_effect=RuntimeError("offline")):
            self.assertEqual(embedding_utils._openai_embedding_usage(openai_encoder(), ["a b"]), (None, 1))


class CreateEmbeddingsTests(Base):
    def embed(self, encoder, chunks, platform_key_id=None):
        with mock.patch.object(OpenAIEmbeddings, "embed_documents", return_value=[[0.1, 0.2]] * len(chunks)), \
                mock.patch.object(embedding_utils, "platform_key_of", return_value=platform_key_id):
            return embedding_utils.create_embeddings(chunks, encoder, customer_id="CU1")

    def test_the_customer_rollup_and_both_cap_counters(self):
        result = self.embed(openai_encoder(), ["one two three", "four"])

        self.assertEqual([r["index"] for r in result], [0, 1])
        writes = self.writes(self.usage)
        rollup = writes["2026-12-16#embedding#OPENAI#text-embedding-3-small"]
        self.assertEqual(rollup["ExpressionAttributeValues"][":tokens"], 4)
        self.assertEqual(rollup["ExpressionAttributeValues"][":calls"], 1)
        self.assertEqual(rollup["ExpressionAttributeValues"][":cost"], Decimal(str(4 / 1_000_000 * 0.02)))
        for cap in ("cap#2026-12-16", "cap#2026-12"):
            self.assertEqual(writes[cap]["ExpressionAttributeValues"],
                             {":n": 1, ":cost": Decimal(str(4 / 1_000_000 * 0.02))})
        self.price.assert_called_once_with("OPENAI", "text-embedding-3-small")
        self.keys.update_item.assert_not_called()

    def test_a_platform_key_call_lands_on_the_key(self):
        self.embed(openai_encoder(), ["one two"], platform_key_id="key-1")

        write = self.keys.update_item.call_args.kwargs
        self.assertEqual(write["Key"], {"keyId": "key-1", "usageDate": "2026-12-16"})
        names, values = write["ExpressionAttributeNames"], write["ExpressionAttributeValues"]
        added = {names[k]: values[":v" + k[2:]] for k in names if k.startswith("#t")}
        self.assertEqual(added["requestCount"], 1)
        self.assertEqual(added["inputTokens"], 2)
        self.assertIn("model#text-embedding-3-small#inputTokens", names.values())

    def test_both_vendors_record_the_same_way(self):
        voyage = embedding_utils.VoyageContextualizedEmbeddings("voyage-context-3", "key")
        with mock.patch.object(voyage, "_call_with_usage", return_value=([[[0.1], [0.2]]], 7)), \
                mock.patch.object(embedding_utils, "platform_key_of", return_value="key-v"):
            embedding_utils.create_embeddings(["a", "b"], voyage, customer_id="CU1")
        self.embed(openai_encoder(), ["a b c"], platform_key_id="key-o")

        rows = set(self.writes(self.usage))
        self.assertTrue({"2026-12-16#embedding#VOYAGE#voyage-context-3",
                         "2026-12-16#embedding#OPENAI#text-embedding-3-small",
                         "cap#2026-12-16", "cap#2026-12"} <= rows)
        self.assertEqual({c.kwargs["Key"]["keyId"] for c in self.keys.update_item.call_args_list},
                         {"key-v", "key-o"})

    def test_a_local_model_records_nothing(self):
        local = mock.Mock()
        local.embed_documents.return_value = [[0.1]]
        embedding_utils.create_embeddings(["a"], local, customer_id="CU1")
        self.usage.update_item.assert_not_called()

    def test_a_server_counts_and_records_off_the_callers_thread(self):
        writes = usage_tracking._BackgroundWrites()
        seen = []
        with mock.patch.object(usage_tracking, "_IN_LAMBDA", False), \
                mock.patch.object(usage_tracking, "_background_writes", writes), \
                mock.patch.object(usage_tracking, "record_embedding_usage",
                                  side_effect=lambda *args, **kwargs: seen.append((args, kwargs))):
            self.embed(openai_encoder(), ["one two"])
            writes._queue.join()
        self.assertEqual(seen, [(("CU1", "OPENAI", "text-embedding-3-small", 2, 2 / 1_000_000 * 0.02),
                                 {"request_count": 1, "platform_key_id": None})])


if __name__ == "__main__":
    unittest.main()
