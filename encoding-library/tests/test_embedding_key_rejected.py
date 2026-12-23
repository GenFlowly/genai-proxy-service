"""A refused embedding key (UA-513): attempted once, never retried, a
platform key reported once, and raised as EmbeddingKeyRejected with none of
the vendor's words, which can quote the key. Semantic chunking's own embed
calls follow the same rule. Rate limits, 5xx and transport errors still
retry. No vendor is reached."""
import unittest
from unittest import mock

from encoding_library.utils import embedding_utils, retry
from encoding_library.utils.embedding_utils import EmbeddingKeyRejected

QUOTED = "sk-" + "proj-****************************abcd"  # a vendor's masked echo, joined at run time


class _VendorError(Exception):
    def __init__(self, message, status=None):
        super().__init__(message)
        self.status_code = status


class _FakeOpenAI:
    model = "text-embedding-3-small"

    def __init__(self, failures):
        self.failures = list(failures)
        self.calls = 0

    def embed_documents(self, texts):
        self.calls += 1
        if self.failures:
            raise self.failures.pop(0)
        return [[0.1, 0.2] for _ in texts]

    def embed_query(self, text):
        return self.embed_documents([text])[0]


def _refused():
    return _VendorError(f"Error code: 401 - Incorrect API key provided: {QUOTED}", status=401)


class RetryRuleTest(unittest.TestCase):
    def test_refused_keys_and_exhausted_credits_are_not_retried(self):
        for exc in (_VendorError("nope", status=401), _VendorError("forbidden", status=403),
                    _VendorError("Error code: 429 - insufficient_quota"), _VendorError("bad request", status=400),
                    type("AuthenticationError", (Exception,), {})("x")):
            self.assertFalse(retry.is_retriable_vendor_error(exc), exc)

    def test_rate_limits_5xx_and_transport_errors_are(self):
        for exc in (_VendorError("slow down", status=429), _VendorError("overloaded", status=503),
                    ConnectionError("reset by peer")):
            self.assertTrue(retry.is_retriable_vendor_error(exc), exc)

    def test_the_status_on_a_response_counts_too(self):
        exc = Exception("boom")
        exc.response = mock.Mock(status_code=401)
        self.assertFalse(retry.is_retriable_vendor_error(exc))


class CreateEmbeddingsTest(unittest.TestCase):
    def setUp(self):
        for patcher in (
            mock.patch.object(embedding_utils, "_openai_encoder_class", return_value=_FakeOpenAI),
            mock.patch.object(embedding_utils, "platform_key_of", return_value="SAK1"),
            mock.patch.object(embedding_utils, "report_platform_key_failure"),
            mock.patch.object(embedding_utils, "_record_embedding_usage_safe"),
            mock.patch.object(retry.time, "sleep"),
        ):
            self.addCleanup(patcher.stop)
            setattr(self, patcher.attribute, patcher.start())

    def test_a_refused_key_is_tried_once_reported_once_and_raised_without_vendor_words(self):
        encoder = _FakeOpenAI([_refused(), _refused()])
        with self.assertRaises(EmbeddingKeyRejected) as raised:
            embedding_utils.create_embeddings(["a"], encoder, customer_id="CU1")
        self.assertEqual(encoder.calls, 1)
        self.report_platform_key_failure.assert_called_once()
        self.assertEqual(self.report_platform_key_failure.call_args.args[0], "SAK1")
        text = str(raised.exception)
        self.assertEqual(text, "The embedding provider 'openai' rejected the key")
        self.assertNotIn("abcd", text)
        self.assertIsNone(raised.exception.__cause__)
        self.assertTrue(raised.exception.__suppress_context__)
        self.assertEqual(raised.exception.code, "EMBEDDING_KEY_REJECTED")

    def test_a_rate_limit_is_retried_and_the_embedding_goes_through(self):
        encoder = _FakeOpenAI([_VendorError("Rate limit reached", status=429)])
        result = embedding_utils.create_embeddings(["a", "b"], encoder, customer_id="CU1")
        self.assertEqual(encoder.calls, 2)
        self.assertEqual([r["index"] for r in result], [0, 1])
        self.report_platform_key_failure.assert_not_called()

    def test_another_failure_is_raised_as_it_is(self):
        boom = _VendorError("bad request", status=400)
        with self.assertRaises(_VendorError):
            embedding_utils.create_embeddings(["a"], _FakeOpenAI([boom]), customer_id="CU1")


class SemanticChunkingTest(unittest.TestCase):
    def setUp(self):
        for patcher in (
            mock.patch.object(embedding_utils, "_openai_encoder_class", return_value=_FakeOpenAI),
            mock.patch.object(embedding_utils, "platform_key_of", return_value="SAK2"),
            mock.patch.object(embedding_utils, "report_platform_key_failure"),
            mock.patch.object(retry.time, "sleep"),
        ):
            self.addCleanup(patcher.stop)
            setattr(self, patcher.attribute, patcher.start())

    def test_its_embed_calls_follow_the_same_rule(self):
        encoder = _FakeOpenAI([_refused()])
        guarded = embedding_utils._guarded_encoder(encoder)
        with self.assertRaises(EmbeddingKeyRejected):
            guarded.embed_documents(["one sentence.", "another."])
        self.assertEqual(encoder.calls, 1)
        self.report_platform_key_failure.assert_called_once()
        self.assertEqual(guarded.embed_query("fine"), [0.1, 0.2])

    def test_a_local_model_is_used_as_it_is(self):
        local = object()
        self.assertIs(embedding_utils._guarded_encoder(local), local)

    def test_semantic_chunking_hands_the_chunker_the_guarded_encoder(self):
        seen = {}

        class Chunker:
            def chunk(self, text):
                return [text]

        def get_chunker(**kwargs):
            seen.update(kwargs)
            return Chunker()

        with mock.patch("encoding_library.chunkers.factory.ChunkerFactory.get_chunker", side_effect=get_chunker):
            embedding_utils.create_chunks("text", _FakeOpenAI([]), chunking_type="semantic")
        self.assertIsNot(type(seen["encoder"]), _FakeOpenAI)
        self.assertTrue(hasattr(seen["encoder"], "embed_documents"))


if __name__ == "__main__":
    unittest.main()
