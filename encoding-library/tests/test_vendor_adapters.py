"""adapters.voyage.VoyageVendor and adapters.openai.OpenAIVendor against a
fake Transport: what they send, how they split, what they return, and what
each failure becomes. No HTTP client is involved."""
import json
import logging
import math
import pathlib
import re
import subprocess
import sys
import textwrap
import unittest
from dataclasses import dataclass, replace
from typing import Any, Optional

from encoding_library.adapters import openai, voyage
from encoding_library.adapters._hosted import unit, wire_text
from encoding_library.adapters.memory import hash_vector, hash_vectors
from encoding_library.adapters.openai import OpenAIVendor
from encoding_library.adapters.voyage import VoyageVendor
from encoding_library.core import metrics
from encoding_library.core.embed.calls import (
    CONTEXT_WINDOW_CHUNKS, INPUT_OVERHEAD_TOKENS, by_document, document_windows, pack_windows, shares, split_calls,
    token_bound,
)
from encoding_library.core.embed.protocol import (
    INPUT_DOCUMENT, INPUT_QUERY, EmbedderUnavailable, EmbeddingError, Limits,
)
from encoding_library.core.net.transport import HttpResponse
from encoding_library.core.registry import ModelSpec

KEY = "vk-fake-1"
DIMS = 8
VOYAGE_SPEC = ModelSpec(id="voyage/voyage-4-large", vendor="voyage", name="voyage-4-large", dims=DIMS, max_tokens=32_000)
OPENAI_SPEC = ModelSpec(id="openai/text-embedding-3-small", vendor="openai", name="text-embedding-3-small", dims=DIMS,
                        max_tokens=8191)


@dataclass
class Sent:
    vendor: str
    method: str
    path: str
    headers: dict
    json: Any
    files: Any
    data: Any
    timeout: float


def answer(body: Any, status: int = 200) -> HttpResponse:
    return HttpResponse(status, json.dumps(body).encode("utf-8"), {"content-type": "application/json"})


def embeddings_answer(sent: Sent, *, dims: int = DIMS, tokens: Optional[int] = 3, scale: float = 3.0) -> HttpResponse:
    """The vendor's answer to an embeddings request: a vector per input, not
    unit length, listed last input first."""
    rows = [{"object": "embedding", "index": i, "embedding": [scale * x for x in hash_vector(text.strip() or "blank", dims)]}
            for i, text in enumerate(sent.json["input"])]
    body = {"object": "list", "data": rows[::-1], "model": sent.json["model"]}
    if tokens is not None:
        body["usage"] = {"total_tokens": tokens * len(rows)}
    return answer(body)


class FakeTransport:
    """A Transport that answers from a script (a response, an exception, or a
    callable of the request), then with embeddings."""

    def __init__(self, *script, injects_key: bool = False):
        self.injects_key = injects_key
        self.sent: list[Sent] = []
        self._script = list(script)

    def request(self, vendor, method, path, *, headers=None, json=None, files=None, data=None, timeout=60.0):
        sent = Sent(vendor, method, path, dict(headers or {}), json, files, data, timeout)
        self.sent.append(sent)
        step = self._script.pop(0) if self._script else embeddings_answer
        if isinstance(step, Exception):
            raise step
        return step(sent) if callable(step) else step


def norm(vector) -> float:
    return math.sqrt(sum(x * x for x in vector))


def cosine(a, b) -> float:
    return sum(x * y for x, y in zip(a, b)) / (norm(a) * norm(b))


class VendorContract:
    """What both vendors must do. A subclass names the vendor."""

    vendor_class: type
    spec: ModelSpec
    name: str

    def make(self, transport, **kwargs):
        return self.vendor_class(transport, backoff=0, **kwargs)

    def expected_body(self, texts, input_type) -> dict:
        raise NotImplementedError

    # --- the request ---------------------------------------------------------
    def test_the_request_goes_to_the_vendors_embeddings_path_with_the_key(self):
        transport = FakeTransport()
        self.make(transport).embed(["alpha beta", "gamma"], spec=self.spec, key=KEY)
        sent = transport.sent[0]
        self.assertEqual((sent.vendor, sent.method, sent.path), (self.name, "POST", "/v1/embeddings"))
        self.assertEqual(sent.headers, {"Authorization": f"Bearer {KEY}"})
        self.assertEqual(sent.json, self.expected_body(["alpha beta", "gamma"], INPUT_DOCUMENT))
        self.assertIsNone(sent.files)
        self.assertIsNone(sent.data)

    def test_a_query_is_sent_as_the_vendor_takes_it(self):
        transport = FakeTransport()
        self.make(transport).embed(["what is it"], spec=self.spec, key=KEY, input_type=INPUT_QUERY)
        self.assertEqual(transport.sent[0].json, self.expected_body(["what is it"], INPUT_QUERY))

    def test_another_input_type_is_refused(self):
        transport = FakeTransport()
        with self.assertRaises(ValueError):
            self.make(transport).embed(["a"], spec=self.spec, key=KEY, input_type="passage")
        self.assertEqual(transport.sent, [])

    def test_no_authorization_header_without_a_key_when_the_transport_adds_it(self):
        transport = FakeTransport(injects_key=True)
        vendor = self.make(transport)
        self.assertTrue(vendor.available(self.spec, None))
        result = vendor.embed(["alpha"], spec=self.spec, key=None)
        self.assertEqual(transport.sent[0].headers, {})
        self.assertEqual(len(result.vectors), 1)

    def test_no_key_and_no_gateway_is_unavailable_and_nothing_is_sent(self):
        for key in (None, ""):
            with self.subTest(key=key):
                transport = FakeTransport()
                vendor = self.make(transport)
                self.assertFalse(vendor.available(self.spec, key))
                with self.assertRaises(EmbedderUnavailable) as raised:
                    vendor.embed(["alpha"], spec=self.spec, key=key)
                self.assertEqual(raised.exception.code, "unavailable")
                self.assertEqual(transport.sent, [])

    def test_a_key_that_no_header_can_carry_is_rejected_and_nothing_is_sent(self):
        for key in (KEY + "\n", "vk fake", "vk-f\u00e9ke", "\ufeffvk-fake", " "):
            with self.subTest(key=key):
                transport = FakeTransport()
                with self.assertRaises(EmbeddingError) as raised:
                    self.make(transport).embed(["alpha"], spec=self.spec, key=key)
                self.assertEqual((raised.exception.code, raised.exception.retriable), ("key_rejected", False))
                self.assertNotIn("fake", str(raised.exception))
                self.assertEqual(transport.sent, [])

    def test_a_key_makes_the_vendor_available(self):
        self.assertTrue(self.make(FakeTransport()).available(self.spec, KEY))

    def test_the_models_prefixes_are_applied(self):
        spec = replace(self.spec, document_prefix="passage: ", query_prefix="query: ")
        transport = FakeTransport()
        vendor = self.make(transport)
        vendor.embed(["alpha", ""], spec=spec, key=KEY)
        vendor.embed(["beta"], spec=spec, key=KEY, input_type=INPUT_QUERY)
        self.assertEqual(transport.sent[0].json["input"], ["passage: alpha", "passage: "])
        self.assertEqual(transport.sent[1].json["input"], ["query: beta"])

    def test_no_texts_is_an_empty_result_and_no_call(self):
        transport = FakeTransport()
        result = self.make(transport).embed([], spec=self.spec, key=KEY)
        self.assertEqual((list(result.vectors), result.tokens, result.calls), ([], None, 0))
        self.assertEqual(transport.sent, [])

    def test_blank_texts_are_sent_as_one_space(self):
        transport = FakeTransport()
        result = self.make(transport).embed(["", "   ", "\n\t", "alpha"], spec=self.spec, key=KEY)
        self.assertEqual(transport.sent[0].json["input"], [" ", " ", " ", "alpha"])
        self.assertEqual(len(result.vectors), 4)

    def test_a_text_that_has_no_utf8_form_is_still_sent(self):
        transport = FakeTransport()
        self.make(transport).embed(["broken \ud800 pair"], spec=self.spec, key=KEY)
        sent = transport.sent[0].json["input"][0]
        self.assertEqual(sent, "broken ? pair")
        json.dumps(sent, ensure_ascii=False).encode("utf-8")

    def test_groups_change_nothing_for_a_model_that_is_not_contextual(self):
        texts = [f"text {n}" for n in range(5)]
        plain, grouped = FakeTransport(), FakeTransport()
        expected = self.make(plain, max_inputs=2).embed(texts, spec=self.spec, key=KEY)
        result = self.make(grouped, max_inputs=2).embed(texts, spec=self.spec, key=KEY, groups=[3, 2])
        self.assertEqual([s.json for s in grouped.sent], [s.json for s in plain.sent])
        self.assertEqual(result, expected)

    # --- splitting -----------------------------------------------------------
    def test_texts_are_split_by_inputs_per_call_and_keep_their_order(self):
        texts = [f"text number {i}" for i in range(7)]
        transport = FakeTransport()
        result = self.make(transport, max_inputs=3).embed(texts, spec=self.spec, key=KEY)
        self.assertEqual([s.json["input"] for s in transport.sent], [texts[0:3], texts[3:6], texts[6:7]])
        self.assertEqual(result.calls, 3)
        self.assertEqual(result.tokens, 3 * 7)
        for text, vector in zip(texts, result.vectors):
            self.assertAlmostEqual(cosine(vector, hash_vector(text, DIMS)), 1.0, places=9)

    def test_texts_are_split_by_the_token_budget(self):
        spec = replace(self.spec, max_tokens=100)
        texts = ["a" * 50, "b" * 50, "c" * 50, "d" * 500, "e" * 10]
        transport = FakeTransport()
        vendor = self.make(transport, max_tokens_per_call=2 * (50 + INPUT_OVERHEAD_TOKENS))
        self.assertEqual(vendor.limits(spec).max_tokens_per_call, 132)
        result = vendor.embed(texts, spec=spec, key=KEY)
        self.assertEqual([s.json["input"] for s in transport.sent],
                         [texts[0:2], texts[2:3], texts[3:4], texts[4:5]])
        self.assertEqual(result.calls, 4)
        self.assertEqual(len(result.vectors), 5)

    def test_the_default_limits_are_the_modules_constants(self):
        module = sys.modules[self.vendor_class.__module__]
        limits = self.make(FakeTransport()).limits(self.spec)
        self.assertEqual(limits, Limits(module.MAX_INPUTS_PER_CALL, module.MAX_TOKENS_PER_CALL))

    def test_the_budget_is_never_under_one_inputs_limit(self):
        vendor = self.make(FakeTransport(), max_tokens_per_call=1000)
        self.assertEqual(vendor.limits(replace(self.spec, max_tokens=32_000)).max_tokens_per_call, 32_000)
        self.assertIsNone(self.make(FakeTransport(), max_tokens_per_call=None).limits(self.spec).max_tokens_per_call)

    # --- the answer ----------------------------------------------------------
    def test_vectors_come_back_in_input_order_at_unit_length(self):
        texts = ["alpha beta", "gamma delta", "epsilon"]
        result = self.make(FakeTransport()).embed(texts, spec=self.spec, key=KEY)
        self.assertEqual(len(result.vectors), 3)
        for text, vector in zip(texts, result.vectors):
            self.assertAlmostEqual(norm(vector), 1.0, places=9)
            self.assertAlmostEqual(cosine(vector, hash_vector(text, DIMS)), 1.0, places=9)
        self.assertEqual(result.calls, 1)
        self.assertEqual(result.tokens, 9)

    def test_tokens_are_none_when_the_vendor_never_reports_them(self):
        transport = FakeTransport(lambda sent: embeddings_answer(sent, tokens=None))
        self.assertIsNone(self.make(transport).embed(["alpha"], spec=self.spec, key=KEY).tokens)

    def test_tokens_are_the_sum_of_the_calls_that_reported_them(self):
        transport = FakeTransport(lambda sent: embeddings_answer(sent, tokens=None),
                                  lambda sent: embeddings_answer(sent, tokens=5))
        result = self.make(transport, max_inputs=1).embed(["alpha", "beta"], spec=self.spec, key=KEY)
        self.assertEqual((result.tokens, result.calls), (5, 2))

    def test_a_token_count_that_is_not_a_count_is_ignored(self):
        for reported in ("12", True, -1, 1.5, None, [3]):
            with self.subTest(reported=reported):
                def step(sent, reported=reported):
                    body = json.loads(embeddings_answer(sent).content)
                    body["usage"] = {"total_tokens": reported}
                    return answer(body)

                self.assertIsNone(self.make(FakeTransport(step)).embed(["alpha"], spec=self.spec, key=KEY).tokens)
        for usage in ("12", [1], None):
            with self.subTest(usage=usage):
                def step(sent, usage=usage):
                    body = json.loads(embeddings_answer(sent).content)
                    body["usage"] = usage
                    return answer(body)

                self.assertIsNone(self.make(FakeTransport(step)).embed(["alpha"], spec=self.spec, key=KEY).tokens)

    def test_an_answer_without_the_expected_shape_is_a_bad_response(self):
        def rows(sent, change):
            body = json.loads(embeddings_answer(sent).content)
            change(body)
            return answer(body)

        def drop_row(body):
            body["data"].pop()

        def repeat_index(body):
            body["data"][0]["index"] = body["data"][1]["index"]

        def no_index(body):
            del body["data"][0]["index"]

        def wrong_dims(body):
            body["data"][0]["embedding"].append(0.5)

        def not_numbers(body):
            body["data"][0]["embedding"] = "AAAA"

        def a_string_inside(body):
            body["data"][0]["embedding"][0] = "0.5"

        def all_zero(body):
            body["data"][0]["embedding"] = [0.0] * DIMS

        def too_large_to_square(body):
            body["data"][0]["embedding"] = [1e154] * DIMS

        def too_large_for_a_float(body):
            body["data"][0]["embedding"][0] = 10 ** 400

        def no_data(body):
            del body["data"]

        def data_not_a_list(body):
            body["data"] = {"0": 1}

        bad = {change.__name__: (lambda sent, change=change: rows(sent, change)) for change in (
            drop_row, repeat_index, no_index, wrong_dims, not_numbers, a_string_inside, all_zero, too_large_to_square,
            too_large_for_a_float, no_data, data_not_a_list)}
        bad["not json"] = HttpResponse(200, b"<html>ok</html>")
        bad["empty"] = HttpResponse(200, b"")
        bad["a list"] = answer([1, 2])
        bad["not a number"] = HttpResponse(200, b'{"data": [{"index": 0, "embedding": [NaN, 1, 1, 1, 1, 1, 1, 1]}, '
                                                b'{"index": 1, "embedding": [1, 1, 1, 1, 1, 1, 1, 1]}]}')
        for name, step in bad.items():
            with self.subTest(name):
                transport = FakeTransport(step)
                with self.assertRaises(EmbeddingError) as raised:
                    self.make(transport).embed(["alpha", "beta"], spec=self.spec, key=KEY)
                self.assertEqual(raised.exception.code, "bad_response")
                self.assertFalse(raised.exception.retriable)
                self.assertEqual(len(transport.sent), 1)

    # --- failures ------------------------------------------------------------
    def failure(self, *script, retries=2) -> tuple[EmbeddingError, FakeTransport]:
        transport = FakeTransport(*script)
        with self.assertRaises(EmbeddingError) as raised:
            self.make(transport, retries=retries).embed(["the patient's note"], spec=self.spec, key=KEY)
        return raised.exception, transport

    def test_a_refused_key_is_key_rejected_and_never_retried(self):
        for status in (401, 403):
            with self.subTest(status=status):
                error, transport = self.failure(answer({"detail": f"Provided API key {KEY} is invalid"}, status))
                self.assertEqual((error.code, error.retriable), ("key_rejected", False))
                self.assertEqual(len(transport.sent), 1)
                self.assertEqual(str(error), f"{self.name} embeddings: HTTP {status}")

    def test_a_rate_limit_is_retried_then_rate_limited(self):
        error, transport = self.failure(*[answer({"detail": "slow down"}, 429)] * 3)
        self.assertEqual((error.code, error.retriable), ("rate_limited", True))
        self.assertEqual(len(transport.sent), 3)
        self.assertEqual(str(error), f"{self.name} embeddings: HTTP 429")

    def test_a_server_error_is_retried_then_unavailable(self):
        for status in (500, 502, 503, 504):
            with self.subTest(status=status):
                error, transport = self.failure(*[HttpResponse(status, b"upstream <html>")] * 3)
                self.assertEqual((error.code, error.retriable), ("unavailable", True))
                self.assertEqual(len(transport.sent), 3)
                self.assertEqual(str(error), f"{self.name} embeddings: HTTP {status}")

    def test_a_network_failure_from_the_transport_is_retried(self):
        down = EmbeddingError("unavailable", f"{self.name}: ConnectError", retriable=True)
        error, transport = self.failure(down, down, down)
        self.assertIs(error, down)
        self.assertEqual(len(transport.sent), 3)

    def test_a_refused_request_is_not_retried(self):
        for status, code in ((400, "bad_request"), (404, "not_found"), (422, "bad_request"), (302, "redirected")):
            with self.subTest(status=status):
                error, transport = self.failure(answer({"detail": "the patient's note is too long"}, status))
                self.assertEqual((error.code, error.retriable), (code, False))
                self.assertEqual(len(transport.sent), 1)

    def test_a_message_never_holds_the_body_the_text_or_the_key(self):
        leaky = {"error": {"message": f"key {KEY} refused for input: the patient's note"}}
        for status in (400, 401, 429, 500):
            with self.subTest(status=status):
                error, _ = self.failure(*[answer(leaky, status)] * 3)
                for secret in (KEY, "patient", "refused"):
                    self.assertNotIn(secret, str(error))
                self.assertIn(str(status), str(error))

    def test_a_rate_limit_then_an_answer_is_a_result(self):
        transport = FakeTransport(answer({"detail": "slow down"}, 429))
        result = self.make(transport).embed(["alpha"], spec=self.spec, key=KEY)
        self.assertEqual(len(transport.sent), 2)
        self.assertEqual(transport.sent[0].json, transport.sent[1].json)
        self.assertEqual((len(result.vectors), result.calls, result.tokens), (1, 1, 3))

    def test_retries_is_the_number_of_further_attempts(self):
        for retries, attempts in ((0, 1), (1, 2), (4, 5)):
            with self.subTest(retries=retries):
                _, transport = self.failure(*[answer({}, 503)] * 6, retries=retries)
                self.assertEqual(len(transport.sent), attempts)
        with self.assertRaises(ValueError):
            self.make(FakeTransport(), retries=-1)

    def test_a_model_of_another_vendor_is_unsupported(self):
        other = ModelSpec(id="acme/embed-1", vendor="acme", name="embed-1", dims=DIMS, max_tokens=512)
        transport = FakeTransport()
        with self.assertRaises(EmbeddingError) as raised:
            self.make(transport).embed(["alpha"], spec=other, key=KEY)
        self.assertEqual(raised.exception.code, "unsupported_model")
        self.assertEqual(transport.sent, [])

    def test_the_vendor_has_the_protocols_attributes(self):
        batch = object()
        self.assertEqual(self.make(FakeTransport()).name, self.name)
        self.assertIsNone(self.make(FakeTransport()).batch)
        self.assertIs(self.make(FakeTransport(), batch=batch).batch, batch)

    # --- what is observed ----------------------------------------------------
    def test_requests_tokens_latency_and_errors_are_counted(self):
        sink = metrics.MemorySink()
        metrics.set_sink(sink, strict=True)
        self.addCleanup(metrics.set_sink, metrics.NullSink())
        labels = {"vendor": self.name, "model": self.spec.name}

        self.make(FakeTransport(answer({}, 429)), max_inputs=1).embed(["alpha", "beta"], spec=self.spec, key=KEY)
        self.assertEqual(sink.total(metrics.EMBED_REQUESTS, **labels), 3)
        self.assertEqual(sink.total(metrics.EMBED_TOKENS, **labels), 6)
        latency = [v for (name, ls), v in sink.observations.items()
                   if name == metrics.EMBED_LATENCY and dict(ls) == labels]
        self.assertEqual(len(latency[0]), 3)
        self.assertEqual(sink.total(metrics.ADAPTER_CALLS, adapter=self.name, operation="embed"), 1)
        self.assertEqual(sink.total(metrics.ADAPTER_ERRORS), 0)

        for script, code in (([answer({}, 401)], "key_rejected"), ([answer({}, 429)] * 3, "rate_limited"),
                             ([answer({}, 500)] * 3, "unavailable"), ([answer({"data": []})], "bad_response")):
            with self.assertRaises(EmbeddingError):
                self.make(FakeTransport(*script)).embed(["alpha"], spec=self.spec, key=KEY)
            self.assertEqual(sink.total(metrics.ADAPTER_ERRORS, adapter=self.name, code=code), 1)
        with self.assertRaises(EmbedderUnavailable):
            self.make(FakeTransport()).embed(["alpha"], spec=self.spec, key=None)
        self.assertEqual(sink.total(metrics.ADAPTER_ERRORS, adapter=self.name, code="unavailable"), 2)

    def test_nothing_of_the_text_the_key_or_the_answer_is_logged(self):
        records: list[logging.LogRecord] = []

        class Keep(logging.Handler):
            def emit(self, record):
                records.append(record)

        handler = Keep(level=logging.DEBUG)
        root = logging.getLogger()
        level = root.level
        root.addHandler(handler)
        root.setLevel(logging.DEBUG)
        try:
            leaky = answer({"error": {"message": f"key {KEY} refused for: the patient's note"}}, 429)
            self.failure(leaky, leaky, leaky)
            self.failure(answer({"error": {"message": f"key {KEY} is invalid"}}, 401))
            self.make(FakeTransport()).embed(["the patient's note"], spec=self.spec, key=KEY)
        finally:
            root.removeHandler(handler)
            root.setLevel(level)
        logged = "\n".join(logging.Formatter("%(name)s %(message)s").format(r) for r in records)
        self.assertIn("(code rate_limited)", logged)
        for secret in (KEY, "patient", "Bearer"):
            self.assertNotIn(secret, logged)


class VoyageVendorTest(VendorContract, unittest.TestCase):
    vendor_class = VoyageVendor
    spec = VOYAGE_SPEC
    name = "voyage"

    def expected_body(self, texts, input_type):
        return {"model": "voyage-4-large", "input": list(texts), "input_type": input_type}

    def test_the_base_url_is_voyages_own_host(self):
        self.assertEqual(voyage.BASE_URL, "https://api.voyageai.com")
        self.assertEqual((voyage.NAME, voyage.EMBEDDINGS_PATH), ("voyage", "/v1/embeddings"))


class VoyageContextualTest(unittest.TestCase):
    """POST /v1/contextualizedembeddings: a list of chunks per document."""

    SPEC = ModelSpec(id="voyage/voyage-context-4", vendor="voyage", name="voyage-context-4", dims=DIMS, max_tokens=32_000,
                     contextual=True)
    tokens = staticmethod(token_bound)

    @staticmethod
    def answer(sent: Sent, *, change=None) -> HttpResponse:
        """A vector per chunk that carries its document's context, not unit
        length, the last document and the last chunk first."""
        spec = VoyageContextualTest.SPEC
        data = [{"object": "list", "index": i, "data": [
            {"object": "embedding", "index": n, "embedding": [3.0 * x for x in vector]}
            for n, vector in enumerate(hash_vectors(document, spec, [len(document)]))][::-1]}
            for i, document in enumerate(sent.json["inputs"])][::-1]
        body = {"object": "list", "data": data, "model": sent.json["model"],
                "usage": {"total_tokens": sum(len(d) for d in sent.json["inputs"])}}
        if change is not None:
            change(body)
        return answer(body)

    def embed(self, texts, *script, spec=SPEC, **kwargs):
        transport = FakeTransport(*(script or [self.answer] * 50))
        vendor = VoyageVendor(transport, backoff=0, tokens=self.tokens)
        return vendor.embed(texts, spec=spec, key=KEY, **kwargs), transport.sent

    def assert_vectors(self, result, texts, contexts) -> None:
        expected = hash_vectors(texts, self.SPEC, contexts)
        self.assertEqual(len(result.vectors), len(expected))
        for got, vector in zip(result.vectors, expected):
            self.assertAlmostEqual(norm(got), 1.0, places=9)
            self.assertAlmostEqual(cosine(got, vector), 1.0, places=9)

    def test_a_document_is_a_list_of_its_chunks_and_the_vectors_keep_the_texts_order(self):
        texts = ["revenue grew", "a third rise", "the patient sleeps", "no change", "of dose"]
        result, sent = self.embed(texts, groups=[2, 3])
        self.assertEqual([(s.vendor, s.method, s.path, s.headers) for s in sent],
                         [("voyage", "POST", "/v1/contextualizedembeddings", {"Authorization": f"Bearer {KEY}"})])
        self.assertEqual(sent[0].json,
                         {"model": "voyage-context-4", "inputs": [texts[:2], texts[2:]], "input_type": "document"})
        self.assert_vectors(result, texts, [2, 3])
        self.assertEqual((result.tokens, result.calls), (5, 1))

    def test_without_groups_every_text_is_a_document_of_its_own(self):
        result, sent = self.embed(["alpha", "beta"])
        self.assertEqual(sent[0].json["inputs"], [["alpha"], ["beta"]])
        self.assert_vectors(result, ["alpha", "beta"], [1, 1])

    def test_a_query_is_a_document_of_one(self):
        _, sent = self.embed(["what is it"], input_type=INPUT_QUERY)
        self.assertEqual(sent[0].json, {"model": "voyage-context-4", "inputs": [["what is it"]], "input_type": "query"})

    def test_the_spec_says_what_is_contextual_not_the_models_name(self):
        _, sent = self.embed(["alpha", "beta"], embeddings_answer, spec=replace(self.SPEC, contextual=False), groups=[2])
        self.assertEqual((sent[0].path, sent[0].json["input"]), ("/v1/embeddings", ["alpha", "beta"]))
        _, sent = self.embed(["alpha"], spec=replace(self.SPEC, id="voyage/x", name="x"))
        self.assertEqual((sent[0].path, sent[0].json["model"]), ("/v1/contextualizedembeddings", "x"))

    def test_documents_are_packed_whole_into_calls_of_32000_tokens(self):
        # 100 bytes under a third of the budget: three documents of two chunks to a call.
        half = (32_000 // 3 - 100) // 2 - INPUT_OVERHEAD_TOKENS
        texts = [f"{n:04d}" + "x" * (half - 4) for n in range(14)]
        result, sent = self.embed(texts, groups=[2] * 7)
        self.assertEqual([[len(d) for d in s.json["inputs"]] for s in sent], [[2, 2, 2], [2, 2, 2], [2]])
        self.assertEqual([t for s in sent for d in s.json["inputs"] for t in d], texts)
        for s in sent:
            self.assertLessEqual(sum(token_bound(t) for d in s.json["inputs"] for t in d), 32_000)
        self.assert_vectors(result, texts, [2] * 7)
        self.assertEqual((result.calls, result.tokens), (3, 14))

    def test_a_document_longer_than_a_call_is_cut_into_windows_of_whole_chunks(self):
        long = [f"{n:04d} " * 800 for n in range(17)]
        texts = ["before", *long, "after"]
        result, sent = self.embed(texts, groups=[1, 17, 1])
        self.assertEqual([[len(d) for d in s.json["inputs"]] for s in sent], [[1, 7], [7], [3, 1]])
        self.assertEqual([t for s in sent for d in s.json["inputs"] for t in d], texts)
        self.assert_vectors(result, texts, [1, 7, 7, 3, 1])

    def test_the_windows_are_the_lambdas_plan(self):
        for count in (1, 24, 25, 26, 50, 60):
            with self.subTest(count=count):
                chunks = [f"chunk {n}" for n in range(count)]
                result, sent = self.embed(chunks, groups=[count])
                self.assertEqual([window for s in sent for window in s.json["inputs"]],
                                 [chunks[i:i + 25] for i in range(0, count, 25)])
                self.assert_vectors(result, chunks, [len(chunks[i:i + 25]) for i in range(0, count, 25)])

    def test_the_window_is_the_lambdas_batch_size(self):
        source = pathlib.Path(__file__).resolve().parents[2] / "encoding-server/handlers/parse_and_chunk_lambda.py"
        if not source.exists():
            self.skipTest("the Lambda is not beside the library")
        size = re.search(r"^BATCH_SIZE = int\(os\.environ\.get\('BATCH_SIZE', (\d+)\)\)$", source.read_text(), re.MULTILINE)
        self.assertEqual(int(size[1]), CONTEXT_WINDOW_CHUNKS)

    def test_a_run_over_the_budget_is_cut_within_itself_and_the_next_one_starts_where_it_did(self):
        chunks = ["x" * 2_000 if n < 25 else f"chunk {n}" for n in range(60)]
        _, sent = self.embed(chunks, groups=[60])
        self.assertEqual([len(window) for s in sent for window in s.json["inputs"]], [15, 10, 25, 10])

    def test_what_fits_by_the_byte_bound_is_not_counted_any_other_way(self):
        def tokens(text):
            raise AssertionError("a count was asked for")

        vendor = VoyageVendor(FakeTransport(*[self.answer] * 3), tokens=tokens)
        vendor.embed(["what is it"], spec=self.SPEC, key=KEY, input_type=INPUT_QUERY)
        vendor.embed(["a"] * 60, spec=self.SPEC, key=KEY, groups=[30, 30])
        with self.assertRaises(AssertionError):
            vendor.embed(["a" * 20_000, "b" * 20_000], spec=self.SPEC, key=KEY, groups=[2])

    # --- an estimate that was wrong ------------------------------------------
    def refusing(self, limit: int, status: int = 400):
        """Voyage with a tokenizer that makes a token of every byte."""
        def step(sent):
            held = sum(len(text) for window in sent.json["inputs"] for text in window)
            return answer({"detail": "too many tokens"}, status) if held > limit else self.answer(sent)

        return step

    def recut(self, sink) -> float:
        return sink.total(metrics.ADAPTER_ERRORS, adapter="voyage", operation="embed", code="windows_recut")

    def sink(self) -> metrics.MemorySink:
        sink = metrics.MemorySink()
        metrics.set_sink(sink, strict=True)
        self.addCleanup(metrics.set_sink, metrics.NullSink())
        return sink

    def test_a_refused_call_is_sent_again_in_windows_cut_by_the_byte_bound(self):
        self.tokens = lambda text: len(text) // 4
        texts = [f"{n:02d}" + "x" * 3_998 for n in range(30)]
        sink = self.sink()
        result, sent = self.embed(texts, *[self.refusing(32_000)] * 50, groups=[30])
        self.assertEqual([[len(w) for w in s.json["inputs"]] for s in sent], [[25, 5], [7], [7], [7], [4], [5]])
        self.assertEqual([t for s in sent[1:] for w in s.json["inputs"] for t in w], texts)
        self.assert_vectors(result, texts, [7, 7, 7, 4, 5])
        self.assertEqual((result.calls, result.tokens), (5, 30))
        self.assertEqual((self.recut(sink), sink.total(metrics.ADAPTER_ERRORS)), (1, 1))

    def test_the_calls_that_were_not_refused_keep_their_windows(self):
        self.tokens = lambda text: 6_000 if text.startswith("y") else 1_200
        texts = ["y" + "x" * 2_000] * 5 + ["x" * 2_000] * 20
        _, sent = self.embed(texts, self.answer, *[self.refusing(32_000)] * 9, groups=[5, 20])
        self.assertEqual([[len(w) for w in s.json["inputs"]] for s in sent], [[5], [20], [15], [5]])

    def test_windows_are_cut_again_only_once(self):
        self.tokens = lambda text: 1
        sink = self.sink()
        transport = FakeTransport(*[answer({}, 400)] * 9)
        with self.assertRaises(EmbeddingError) as raised:
            VoyageVendor(transport, tokens=self.tokens).embed(["x" * 4_000] * 20, spec=self.SPEC, key=KEY, groups=[20])
        self.assertEqual((raised.exception.code, len(transport.sent), self.recut(sink)), ("bad_request", 2, 1))

    def test_a_refusal_that_no_smaller_window_answers_stands(self):
        sink = self.sink()
        for status, texts in ((400, ["x" * 900] * 20), (401, ["x" * 4_000] * 20), (403, ["x" * 4_000] * 20),
                              (404, ["x" * 4_000] * 20), (429, ["x" * 4_000] * 20), (500, ["x" * 4_000] * 20)):
            with self.subTest(status=status):
                transport = FakeTransport(*[answer({}, status)] * 9)
                with self.assertRaises(EmbeddingError):
                    VoyageVendor(transport, backoff=0, retries=0, tokens=lambda text: 1).embed(
                        texts, spec=self.SPEC, key=KEY, groups=[20])
                self.assertEqual((len(transport.sent), self.recut(sink)), (1, 0))

    def test_a_standard_model_is_never_sent_again(self):
        transport = FakeTransport(*[answer({}, 400)] * 9)
        with self.assertRaises(EmbeddingError):
            VoyageVendor(transport).embed(["x" * 4_000] * 20, spec=VOYAGE_SPEC, key=KEY, groups=[20])
        self.assertEqual(len(transport.sent), 1)

    def test_a_chunk_over_the_budget_alone_is_sent_alone(self):
        _, sent = self.embed(["a", "b" * 40_000, "c"], groups=[3])
        self.assertEqual([[len(d) for d in s.json["inputs"]] for s in sent], [[1], [1], [1]])

    def test_a_call_holds_at_most_a_thousand_chunks(self):
        _, sent = self.embed(["a"] * 2100)
        self.assertEqual([len(s.json["inputs"]) for s in sent], [1000, 1000, 100])

    def test_the_limits_are_the_contextual_ones_whatever_the_vendor_was_given(self):
        vendor = VoyageVendor(FakeTransport(), max_inputs=3, max_tokens_per_call=50)
        self.assertEqual(vendor.limits(self.SPEC), Limits(1000, 32_000))
        self.assertEqual(vendor.limits(replace(self.SPEC, max_tokens=120_000)), Limits(1000, 32_000))
        self.assertEqual(vendor.limits(replace(self.SPEC, max_tokens=16_000)), Limits(1000, 16_000))

    def test_blank_chunks_and_prefixes(self):
        _, sent = self.embed(["", "alpha"], groups=[2])
        self.assertEqual(sent[0].json["inputs"], [[" ", "alpha"]])
        _, sent = self.embed(["alpha"], spec=replace(self.SPEC, query_prefix="query: "), input_type=INPUT_QUERY)
        self.assertEqual(sent[0].json["inputs"], [["query: alpha"]])

    def test_groups_that_do_not_cover_the_texts_are_refused(self):
        for groups in ([1], [2, 1], [2, 0], [3, -1], []):
            transport = FakeTransport()
            with self.subTest(groups=groups), self.assertRaises(ValueError):
                VoyageVendor(transport).embed(["a", "b"], spec=self.SPEC, key=KEY, groups=groups)
            self.assertEqual(transport.sent, [])

    def test_no_texts_is_an_empty_result_and_no_call(self):
        for groups in (None, []):
            result, sent = self.embed([], groups=groups)
            self.assertEqual((list(result.vectors), result.tokens, result.calls, sent), ([], None, 0, []))

    def test_an_answer_without_the_expected_shape_is_a_bad_response(self):
        def drop_document(body):
            body["data"].pop()

        def drop_chunk(body):
            body["data"][0]["data"].pop()

        def move_chunk(body):
            body["data"][0]["data"].append(body["data"][1]["data"].pop())

        def repeat_document(body):
            body["data"][0]["index"] = body["data"][1]["index"]

        def flat(body):
            body["data"] = body["data"][0]["data"]

        def wrong_dims(body):
            body["data"][0]["data"][0]["embedding"].append(0.5)

        for change in (drop_document, drop_chunk, move_chunk, repeat_document, flat, wrong_dims):
            with self.subTest(change.__name__), self.assertRaises(EmbeddingError) as raised:
                self.embed(["a", "b", "c", "d"], lambda sent, change=change: self.answer(sent, change=change), groups=[2, 2])
            self.assertEqual(raised.exception.code, "bad_response")

    def test_a_failure_is_the_same_as_a_standard_models(self):
        with self.assertRaises(EmbeddingError) as raised:
            self.embed(["alpha"], answer({"detail": "no"}, 401))
        self.assertEqual((raised.exception.code, str(raised.exception)), ("key_rejected", "voyage embeddings: HTTP 401"))
        result, sent = self.embed(["alpha"], answer({}, 429), self.answer)
        self.assertEqual((len(sent), result.calls), (2, 1))


class OpenAIVendorTest(VendorContract, unittest.TestCase):
    vendor_class = OpenAIVendor
    spec = OPENAI_SPEC
    name = "openai"

    def expected_body(self, texts, input_type):
        return {"model": "text-embedding-3-small", "input": list(texts), "encoding_format": "float"}

    def test_the_base_url_is_openais_own_host(self):
        self.assertEqual(openai.BASE_URL, "https://api.openai.com")
        self.assertEqual((openai.NAME, openai.EMBEDDINGS_PATH), ("openai", "/v1/embeddings"))

    def test_a_contextual_model_is_unsupported(self):
        transport = FakeTransport()
        with self.assertRaises(EmbeddingError) as raised:
            self.make(transport).embed(["alpha"], spec=replace(self.spec, contextual=True), key=KEY, groups=[1])
        self.assertEqual((raised.exception.code, raised.exception.retriable), ("unsupported_model", False))
        self.assertEqual(transport.sent, [])

    def test_no_input_type_is_sent(self):
        transport = FakeTransport()
        vendor = self.make(transport)
        vendor.embed(["a"], spec=self.spec, key=KEY)
        vendor.embed(["a"], spec=self.spec, key=KEY, input_type=INPUT_QUERY)
        for sent in transport.sent:
            self.assertNotIn("input_type", sent.json)

    def test_exhausted_credit_is_not_a_rate_limit_and_is_not_retried(self):
        for field in ("code", "type"):
            with self.subTest(field=field):
                body = {"error": {"message": "You exceeded your current quota", field: "insufficient_quota"}}
                error, transport = self.failure(answer(body, 429))
                self.assertEqual((error.code, error.retriable), ("quota_exhausted", False))
                self.assertEqual(len(transport.sent), 1)
                self.assertEqual(str(error), "openai embeddings: HTTP 429")

    def test_only_a_429_names_exhausted_credit(self):
        body = {"error": {"message": "quota", "code": "insufficient_quota", "type": "insufficient_quota"}}
        for status, code in ((400, "bad_request"), (401, "key_rejected"), (500, "unavailable")):
            with self.subTest(status=status):
                error, _ = self.failure(*[answer(body, status)] * 3)
                self.assertEqual(error.code, code)

    def test_a_429_with_any_other_body_is_a_rate_limit(self):
        for body in (b"", b"[]", b'{"error": "insufficient_quota"}', b'{"error": {"code": "rate_limit_exceeded"}}'):
            with self.subTest(body=body):
                error, transport = self.failure(*[HttpResponse(429, body)] * 3)
                self.assertEqual(error.code, "rate_limited")
                self.assertEqual(len(transport.sent), 3)


class HelpersTest(unittest.TestCase):
    def test_unit_refuses_what_is_not_a_vector(self):
        for bad in (None, [], "abc", [1, "2"], [True, 1.0], [0, 0.0], [float("inf"), 1.0], [float("nan")], (1.0, 2.0),
                    [[1.0]], [1e154, 1e154], [10 ** 400]):
            with self.subTest(bad=bad), self.assertRaises(ValueError):
                unit(bad)
        self.assertEqual(unit([3, 4.0]), [0.6, 0.8])

    def test_wire_text(self):
        self.assertEqual(wire_text("a b"), "a b")
        self.assertEqual(wire_text(""), " ")
        self.assertEqual(wire_text("\u00a0 \n"), " ")
        with self.assertRaises(TypeError):
            wire_text(None)

    def test_the_token_bound_is_never_under_a_real_count(self):
        self.assertEqual(token_bound("abc"), 3 + INPUT_OVERHEAD_TOKENS)
        self.assertEqual(token_bound("\u00e9\u4e2d"), 5 + INPUT_OVERHEAD_TOKENS)
        self.assertEqual(token_bound("\ud800"), 3 + INPUT_OVERHEAD_TOKENS)

    def test_split_calls(self):
        self.assertEqual(split_calls([], Limits(2)), [])
        self.assertEqual(split_calls(["a", "b", "c"], Limits(2)), [["a", "b"], ["c"]])
        self.assertEqual(split_calls(["a", "b", "c"], Limits(10, 3), tokens=lambda t: 2), [["a"], ["b"], ["c"]])
        self.assertEqual(split_calls(["a", "b", "c"], Limits(10, 4), tokens=lambda t: 2), [["a", "b"], ["c"]])
        self.assertEqual(split_calls(["aaaa", "b"], Limits(10, 2), tokens=len), [["aaaa"], ["b"]])
        with self.assertRaises(ValueError):
            split_calls(["a"], Limits(0))

    def test_by_document(self):
        self.assertEqual(by_document(["a", "b", "c"], [2, 1]), [["a", "b"], ["c"]])
        self.assertEqual(by_document(["a", "b"], None), [["a"], ["b"]])
        self.assertEqual(by_document([], None), [])
        for groups in ([1], [1, 2], [2, 0], [-1, 3]):
            with self.subTest(groups=groups), self.assertRaises(ValueError):
                by_document(["a", "b"], groups)

    def test_windows_are_packed_whole(self):
        document = ["aa", "bb", "cc", "dd", "ee"]
        windows = document_windows(document, Limits(10, 4), tokens=len)
        self.assertEqual(windows, [["aa", "bb"], ["cc", "dd"], ["ee"]])
        self.assertEqual(document_windows(document, Limits(10, 10), tokens=len), [document])
        self.assertEqual(pack_windows(windows, Limits(10, 6), tokens=len), [windows[:1], windows[1:]])
        self.assertEqual(pack_windows(windows, Limits(3, 100), tokens=len), [windows[:1], windows[1:]])
        self.assertEqual(pack_windows(windows, Limits(10, None)), [windows])
        self.assertEqual(pack_windows([["aaaaaa"], ["b"]], Limits(10, 4), tokens=len), [[["aaaaaa"]], [["b"]]])
        self.assertEqual(pack_windows([], Limits(10, 4)), [])

    def test_shares_are_whole_numbers_that_add_up(self):
        for total, weights in ((0, [1, 1]), (1, [1, 1, 1]), (100, [1, 2, 3]), (7, [5]), (3, [1000, 1])):
            with self.subTest(total=total, weights=weights):
                self.assertEqual(sum(shares(total, weights)), total)
        self.assertEqual(shares(4, [1, 1, 1]), [2, 1, 1])
        self.assertEqual(shares(None, [1, 2]), [None, None])


class NoSdkTest(unittest.TestCase):
    def test_both_vendors_embed_with_no_sdk_no_langchain_and_no_http_client_importable(self):
        probe = textwrap.dedent("""
            import json, sys

            blocked = ("httpx", "requests", "voyageai", "openai", "langchain", "langchain_core", "langchain_openai",
                       "langchain_voyageai", "tiktoken", "numpy", "tokenizers", "boto3", "pydantic")

            class Block:
                def find_spec(self, name, path=None, target=None):
                    if name.split(".")[0] in blocked:
                        raise ImportError(f"blocked: {name}")
                    return None

            sys.meta_path.insert(0, Block())
            from encoding_library.adapters.openai import OpenAIVendor
            from encoding_library.adapters.voyage import VoyageVendor
            from encoding_library.core.net.transport import HttpResponse
            from encoding_library.core.registry import ModelSpec

            class Transport:
                def request(self, vendor, method, path, **kwargs):
                    rows = [{"index": i, "embedding": [3.0, 4.0]} for i, _ in enumerate(kwargs["json"]["input"])]
                    return HttpResponse(200, json.dumps({"data": rows, "usage": {"total_tokens": 2}}).encode())

            for cls, vendor in ((VoyageVendor, "voyage"), (OpenAIVendor, "openai")):
                spec = ModelSpec(id=f"{vendor}/m", vendor=vendor, name="m", dims=2, max_tokens=100)
                result = cls(Transport()).embed(["a", "b"], spec=spec, key="k")
                assert [list(v) for v in result.vectors] == [[0.6, 0.8], [0.6, 0.8]], result
            print(",".join(sorted(set(blocked) & {m.split(".")[0] for m in sys.modules})))
        """)
        done = subprocess.run([sys.executable, "-c", probe], capture_output=True, text=True)
        self.assertEqual(done.returncode, 0, done.stderr[-2000:])
        self.assertEqual(done.stdout.strip(), "")


if __name__ == "__main__":
    unittest.main()
