"""The vendor adapters ask the vendor for what the earlier path asks for, and
read its answer to the same vectors.

The earlier path (utils.embedding_utils over langchain and the vendors' SDKs)
runs here down to its HTTP layer, which is replaced by a recorder; the adapters
run against a fake Transport. Nothing reaches the network."""
import base64
import json
import math
import struct
import unittest
from unittest import mock

from encoding_library.adapters import openai, voyage
from encoding_library.adapters.openai import OpenAIVendor
from encoding_library.adapters.voyage import VoyageVendor
from encoding_library.core.embed.protocol import INPUT_DOCUMENT, INPUT_QUERY
from encoding_library.core.net.transport import HttpResponse
from encoding_library.core.registry import ModelSpec

KEY = "vk-fake-1"
TEXTS = ["The quarterly report is due on Friday.", "caf\u00e9 \u4e2d\u6587 notes", "third chunk"]
# What a vendor returns for TEXTS: unit length to float32 precision, as the hosted models answer.
RECORDED = [[0.5, -0.5, 0.5, 0.5], [0.1, 0.7, -0.7, 0.1], [0.0, 0.6, 0.0, -0.8]]
TOKENS = 21


def as_base64(vector) -> str:
    return base64.b64encode(struct.pack(f"<{len(vector)}f", *vector)).decode("ascii")


def _dump(body) -> bytes:
    return json.dumps(body).encode("utf-8")


def cosine(a, b) -> float:
    dot = sum(x * y for x, y in zip(a, b))
    return dot / (math.sqrt(sum(x * x for x in a)) * math.sqrt(sum(y * y for y in b)))


class RecordingTransport:
    """A Transport that keeps the request and answers with the recorded vectors as JSON numbers."""

    def __init__(self, usage: dict):
        self.sent = []
        self._usage = usage

    def request(self, vendor, method, path, *, headers=None, json=None, files=None, data=None, timeout=60.0):
        self.sent.append({"vendor": vendor, "method": method, "path": path, "headers": dict(headers or {}), "json": json})
        rows = [{"object": "embedding", "index": i, "embedding": RECORDED[i]} for i in range(len(json["input"]))]
        body = {"object": "list", "data": rows, "model": json["model"], "usage": self._usage}
        return HttpResponse(200, _dump(body))


class VoyageParityTest(unittest.TestCase):
    MODEL = "voyage-4-large"
    SPEC = ModelSpec(id=f"voyage/{MODEL}", vendor="voyage", name=MODEL, dims=4, max_tokens=32_000)

    def setUp(self):
        try:
            import requests
            from langchain_voyageai import VoyageAIEmbeddings
        except ImportError as e:
            self.skipTest(f"the earlier API's dependencies are not installed: {e}")
        self.old_requests = []
        test = self

        class Answer:
            status_code = 200
            headers = {"Content-Type": "application/json"}

            def __init__(self, body):
                self.content = json.dumps(body).encode("utf-8")
                self.text = self.content.decode("utf-8")

            def json(self):
                return json.loads(self.content)

        def record(session, method, url, **kwargs):
            body = json.loads(kwargs["data"])
            test.old_requests.append({"method": method.upper(), "url": url, "headers": dict(kwargs["headers"]),
                                      "json": body})
            encode = as_base64 if body.get("encoding_format") == "base64" else list
            rows = [{"object": "embedding", "index": i, "embedding": encode(RECORDED[i])}
                    for i in range(len(body["input"]))]
            return Answer({"object": "list", "data": rows, "model": body["model"],
                           "usage": {"total_tokens": TOKENS}})

        self.encoder = VoyageAIEmbeddings(model=self.MODEL, api_key=KEY)
        for patch in (mock.patch.object(requests.Session, "request", record),
                      # _build_batches counts tokens with the model's Hugging Face tokenizer (a download).
                      mock.patch.object(type(self.encoder._client), "tokenize",
                                        lambda client, texts, model=None: [[0] * len(t) for t in texts])):
            patch.start()
            self.addCleanup(patch.stop)

    def test_documents_are_requested_and_read_alike(self):
        from encoding_library.utils import embedding_utils

        old = embedding_utils.create_embeddings(TEXTS, self.encoder)
        old_vectors, old_tokens, old_calls = embedding_utils._embed_voyage_with_usage(self.encoder, TEXTS)
        transport = RecordingTransport({"total_tokens": TOKENS})
        new = VoyageVendor(transport).embed(TEXTS, spec=self.SPEC, key=KEY, input_type=INPUT_DOCUMENT)

        old_request, new_request = self.old_requests[0], transport.sent[0]
        self.assertEqual(old_request["url"], voyage.BASE_URL + new_request["path"])
        self.assertEqual((old_request["method"], new_request["method"]), ("POST", "POST"))
        self.assertEqual(old_request["headers"]["Authorization"], new_request["headers"]["Authorization"])
        for field in ("model", "input", "input_type"):
            self.assertEqual(old_request["json"][field], new_request["json"][field], field)
        self.assertEqual(new_request["json"]["input"], TEXTS)
        self.assertEqual(new_request["json"]["input_type"], "document")
        # What the earlier request also names is the vendor's default (truncation on, the model's own
        # dimension and float values) or the wire form of the same numbers (base64).
        extra = {k: v for k, v in old_request["json"].items() if k not in new_request["json"]}
        self.assertEqual(extra, {"truncation": True, "output_dtype": None, "output_dimension": None,
                                 "encoding_format": "base64"})
        self.assertEqual(set(new_request["json"]) - set(old_request["json"]), set())

        self.assertEqual([row["index"] for row in old], [0, 1, 2])
        for row, old_vector, new_vector in zip(old, old_vectors, new.vectors):
            self.assertAlmostEqual(cosine(row["vector"], new_vector), 1.0, places=6)
            self.assertAlmostEqual(cosine(old_vector, new_vector), 1.0, places=6)
            self.assertAlmostEqual(math.sqrt(sum(x * x for x in new_vector)), 1.0, places=9)
        self.assertEqual((new.tokens, new.calls), (old_tokens, old_calls))
        self.assertEqual((new.tokens, new.calls), (TOKENS, 1))

    def test_a_query_is_requested_and_read_alike(self):
        old_vector = self.encoder.embed_query(TEXTS[0])
        transport = RecordingTransport({"total_tokens": 9})
        new = VoyageVendor(transport).embed([TEXTS[0]], spec=self.SPEC, key=KEY, input_type=INPUT_QUERY)

        old_request, new_request = self.old_requests[0], transport.sent[0]
        for field in ("model", "input", "input_type"):
            self.assertEqual(old_request["json"][field], new_request["json"][field], field)
        self.assertEqual(new_request["json"]["input_type"], "query")
        self.assertAlmostEqual(cosine(old_vector, new.vectors[0]), 1.0, places=6)


class VoyageContextualParityTest(unittest.TestCase):
    MODEL = "voyage-context-4"
    SPEC = ModelSpec(id=f"voyage/{MODEL}", vendor="voyage", name=MODEL, dims=4, max_tokens=32_000, contextual=True)

    def setUp(self):
        try:
            import requests

            from encoding_library.utils.embedding_utils import VoyageContextualizedEmbeddings
        except ImportError as e:
            self.skipTest(f"the earlier API's dependencies are not installed: {e}")
        self.old_requests = []

        def post(url, **kwargs):
            self.old_requests.append({"url": url, **kwargs})
            return mock.Mock(json=lambda: self.recorded(kwargs["json"]))

        patch = mock.patch.object(requests, "post", post)
        patch.start()
        self.addCleanup(patch.stop)
        self.encoder = VoyageContextualizedEmbeddings(model=self.MODEL, api_key=KEY)

    @staticmethod
    def recorded(body) -> dict:
        return {"object": "list", "model": body["model"], "usage": {"total_tokens": TOKENS}, "data": [
            {"object": "list", "index": i, "data": [
                {"object": "embedding", "index": n, "embedding": RECORDED[n]} for n in range(len(document))][::-1]}
            for i, document in enumerate(body["inputs"])]}

    def both(self, old, texts, **kwargs):
        sent = []

        class Transport:
            def request(self, vendor, method, path, *, headers=None, json=None, **ignored):
                sent.append({"url": voyage.BASE_URL + path, "headers": headers, "json": json})
                return HttpResponse(200, _dump(VoyageContextualParityTest.recorded(json)))

        old_vectors = old(texts)
        new = VoyageVendor(Transport()).embed(texts, spec=self.SPEC, key=KEY, **kwargs)
        self.assertEqual((len(self.old_requests), len(sent)), (1, 1))
        self.assertEqual(self.old_requests[0]["url"], sent[0]["url"])
        self.assertEqual(self.old_requests[0]["json"], sent[0]["json"])
        self.assertEqual(self.old_requests[0]["headers"]["Authorization"], sent[0]["headers"]["Authorization"])
        for old_vector, new_vector in zip(old_vectors, new.vectors, strict=True):
            self.assertAlmostEqual(cosine(old_vector, new_vector), 1.0, places=9)
        return new

    def test_a_short_document_is_requested_and_read_alike(self):
        new = self.both(self.encoder.embed_documents, TEXTS, groups=[len(TEXTS)])
        self.assertEqual((new.tokens, new.calls), (TOKENS, 1))

    def test_a_query_is_requested_and_read_alike(self):
        self.both(lambda texts: [self.encoder.embed_query(texts[0])], TEXTS[:1], input_type=INPUT_QUERY)


class _ByteEncoding:
    """A tiktoken stand-in that can be read back: a token per UTF-8 byte."""

    def encode(self, text, **kwargs):
        return list(text.encode("utf-8"))

    def encode_ordinary(self, text):
        return list(text.encode("utf-8"))

    def decode(self, tokens):
        return bytes(tokens).decode("utf-8")


class OpenAIParityTest(unittest.TestCase):
    MODEL = "text-embedding-3-small"
    SPEC = ModelSpec(id=f"openai/{MODEL}", vendor="openai", name=MODEL, dims=4, max_tokens=8191)

    def setUp(self):
        try:
            import httpx
            from langchain_openai import OpenAIEmbeddings
        except ImportError as e:
            self.skipTest(f"the earlier API's dependencies are not installed: {e}")
        self.old_requests = []

        def record(request):
            body = json.loads(request.content)
            self.old_requests.append({"method": request.method, "url": str(request.url),
                                      "headers": dict(request.headers), "json": body})
            encode = as_base64 if body.get("encoding_format") == "base64" else list
            rows = [{"object": "embedding", "index": i, "embedding": encode(RECORDED[i])}
                    for i in range(len(body["input"]))]
            return httpx.Response(200, json={"object": "list", "data": rows, "model": body["model"],
                                             "usage": {"prompt_tokens": TOKENS, "total_tokens": TOKENS}})

        # langchain_openai sends each text as the token ids tiktoken gives it (its encoding file is a download).
        patch = mock.patch("tiktoken.encoding_for_model", return_value=_ByteEncoding())
        patch.start()
        self.addCleanup(patch.stop)
        client = httpx.Client(transport=httpx.MockTransport(record))
        self.addCleanup(client.close)
        self.encoder = OpenAIEmbeddings(model=self.MODEL, api_key=KEY, http_client=client, max_retries=0)

    def test_documents_are_requested_and_read_alike(self):
        from encoding_library.utils import embedding_utils

        old = embedding_utils.create_embeddings(TEXTS, self.encoder)
        transport = RecordingTransport({"prompt_tokens": TOKENS, "total_tokens": TOKENS})
        new = OpenAIVendor(transport).embed(TEXTS, spec=self.SPEC, key=KEY, input_type=INPUT_DOCUMENT)

        self.assertEqual(len(self.old_requests), 1)
        old_request, new_request = self.old_requests[0], transport.sent[0]
        self.assertEqual(old_request["url"], openai.BASE_URL + new_request["path"])
        self.assertEqual((old_request["method"], new_request["method"]), ("POST", "POST"))
        self.assertEqual(old_request["headers"]["authorization"], new_request["headers"]["Authorization"])
        self.assertEqual(old_request["json"]["model"], new_request["json"]["model"])
        # The earlier path sends a text as its token ids; read back, they are the text the adapter sends.
        self.assertEqual([_ByteEncoding().decode(tokens) for tokens in old_request["json"]["input"]],
                         new_request["json"]["input"])
        self.assertEqual(new_request["json"]["input"], TEXTS)
        self.assertNotIn("input_type", old_request["json"])
        self.assertNotIn("input_type", new_request["json"])
        self.assertEqual(set(old_request["json"]), set(new_request["json"]))
        self.assertEqual((old_request["json"]["encoding_format"], new_request["json"]["encoding_format"]),
                         ("base64", "float"))

        self.assertEqual([row["index"] for row in old], [0, 1, 2])
        for row, new_vector in zip(old, new.vectors):
            self.assertAlmostEqual(cosine(row["vector"], new_vector), 1.0, places=6)
            self.assertAlmostEqual(math.sqrt(sum(x * x for x in new_vector)), 1.0, places=9)
        self.assertEqual((new.tokens, new.calls), (TOKENS, 1))

    def test_the_adapter_makes_the_requests_the_earlier_path_counts(self):
        from encoding_library.utils import embedding_utils

        _, requests = embedding_utils._openai_embedding_usage(self.encoder, TEXTS)
        transport = RecordingTransport({"prompt_tokens": TOKENS, "total_tokens": TOKENS})
        new = OpenAIVendor(transport).embed(TEXTS, spec=self.SPEC, key=KEY)
        self.assertEqual((new.calls, len(transport.sent)), (requests, requests))


if __name__ == "__main__":
    unittest.main()
