"""adapters.voyage_batch.VoyageBatch and adapters.openai_batch.OpenAIBatch over
a fake of each vendor's server: the requests they make, what a result line
becomes, and what each failure becomes. tests/test_batch_embedder_conformance.py
holds them to the shared contract."""
import json
import logging
import unittest
from dataclasses import asdict, replace
from unittest import mock

from conformance.batch_embedder import KEY, NOW, TEXTS, cosine, inputs_for
from conformance.fake_batch_vendor import FakeOpenAIBatches, FakeVoyageBatches

from encoding_library.adapters import openai, voyage
from encoding_library.adapters._hosted_batch import EXTRA_BATCH, METADATA_JOB, file_name, line_of, result_of
from encoding_library.adapters.memory import hash_vector, hash_vectors
from encoding_library.adapters.openai_batch import OpenAIBatch
from encoding_library.adapters.voyage import VoyageVendor
from encoding_library.adapters.voyage_batch import VoyageBatch, Window, window_of
from encoding_library.core import metrics
from encoding_library.core.embed.batching import jsonl, line_bytes
from encoding_library.core.embed.calls import token_bound
from encoding_library.core.embed.protocol import (
    EXTRA_ACCOUNT, GROUP_ID_CHARS, BatchInput, BatchJob, BatchLimits, BatchState, EmbedderUnavailable, EmbeddingError,
)
from encoding_library.core.net.transport import HttpResponse
from encoding_library.core.pipeline.ids import key_mark
from encoding_library.core.pipeline.ids import job_name
from encoding_library.core.registry import ModelSpec

DIMS = 8
NOTE = "the patient's note text"
JOB = "5f0c-our-own-id"
METADATA = {"metadata": {METADATA_JOB: job_name(JOB)}}


def http(status: int, body=None) -> HttpResponse:
    return HttpResponse(status, json.dumps(body if body is not None else {}).encode("utf-8"))


class HostedBatchContract:
    server_class: type
    batch_class: type
    spec: ModelSpec
    name: str
    window: str

    def setUp(self):
        self.server = self.server_class(dims=DIMS, key=KEY)
        self.batch = self.make()

    def make(self, server=None, **kwargs):
        return self.batch_class(server or self.server, clock=lambda: NOW, backoff=0, **kwargs)

    def submit(self, inputs=None, batch=None, **kwargs) -> BatchJob:
        kwargs = {"spec": self.spec, "key": KEY, "job_id": JOB, **kwargs}
        return (batch or self.batch).submit(inputs or inputs_for(TEXTS), **kwargs)

    def results(self, job) -> dict:
        return {r.custom_id: r for r in self.batch.results(job, key=KEY)}

    def error(self, call) -> EmbeddingError:
        with self.assertRaises(EmbeddingError) as raised:
            call()
        return raised.exception

    def calls(self, since: int = 0) -> list[tuple[str, str]]:
        return [(r["method"], r["path"]) for r in self.server.requests[since:]]

    def expected_line(self, custom_id: str, text: str) -> dict:
        raise NotImplementedError

    def expected_batch(self, file_id: str) -> dict:
        raise NotImplementedError

    # --- submit --------------------------------------------------------------
    def test_submit_uploads_the_request_file_then_creates_the_batch(self):
        job = self.submit([BatchInput("id one", "alpha"), BatchInput("id two", "caf\u00e9")])
        self.assertEqual(self.calls(), [("POST", "/v1/files"), ("POST", "/v1/batches")])
        upload, create = self.server.requests
        for request in (upload, create):
            self.assertEqual((request["vendor"], request["headers"]), (self.name, {"Authorization": f"Bearer {KEY}"}))
        self.assertEqual(upload["data"], {"purpose": "batch"})
        name, content, content_type = upload["files"]["file"]
        self.assertEqual((name, content_type), (f"{job_name(JOB)}.jsonl", "application/jsonl"))
        self.assertEqual([json.loads(line) for line in content.split(b"\n")],
                         [self.expected_line("id one", "alpha"), self.expected_line("id two", "caf\u00e9")])
        self.assertEqual(create["json"], {**self.expected_batch("file-1"), **METADATA})
        self.assertEqual(job, BatchJob(self.name, JOB, self.spec.id, NOW, 2,
                                       {"batch_id": "batch-1", "input_file_id": "file-1"}))
        self.assertNotIn(JOB, str([{**request, "headers": {}} for request in self.server.requests]))

    def test_blank_texts_and_the_models_prefix_go_out_as_in_a_sync_call(self):
        inputs = inputs_for(["", " \n", "alpha", "broken \ud800 pair"])
        job = self.submit(inputs)
        self.assertEqual([self.server.read_line(line) for line in self.server.lines(job.extra[EXTRA_BATCH])],
                         [" ", " ", "alpha", "broken ? pair"])
        job = self.submit(inputs[2:3], spec=replace(self.spec, document_prefix="passage: ", query_prefix="query: "))
        line, = self.server.lines(job.extra[EXTRA_BATCH])
        self.assertEqual(self.server.read_line(line), "passage: alpha")

    def test_the_line_size_a_split_counts_is_never_under_the_line(self):
        for text in ("", "a", "caf\u00e9 \u4e2d\u6587 \U0001f600", 'q"\\\n\x00\u2028' * 50, "\ud800"):
            for custom_id in ("x" * 64, "\u4e2d" * 64):
                item = BatchInput(custom_id, text)
                with self.subTest(text=text[:10], custom_id=custom_id[:2]):
                    job = self.submit([item])
                    self.assertLessEqual(len(self.server.files[job.extra["input_file_id"]]) + 1, line_bytes(item))

    def test_no_authorization_header_when_the_transport_adds_the_key(self):
        server = self.server_class(dims=DIMS, injects_key=True)
        batch = self.make(server)
        job = batch.submit(inputs_for(TEXTS), spec=self.spec, key=None, job_id=JOB)
        server.finish(job.extra[EXTRA_BATCH])
        self.assertEqual(len(list(batch.results(job, key=None))), len(TEXTS))
        self.assertEqual([r["headers"] for r in server.requests], [{}] * len(server.requests))

    def test_no_key_and_no_gateway_is_unavailable_and_nothing_is_sent(self):
        job = BatchJob(self.name, JOB, self.spec.id, NOW, 1, {EXTRA_BATCH: "batch-1"})
        self.assertFalse(self.error(lambda: self.submit(key=None)).unsure)
        for call in (lambda: self.submit(key=None), lambda: self.batch.status(job, key=None),
                     lambda: list(self.batch.results(job, key=None)), lambda: self.batch.cancel(job, key=None)):
            self.assertIsInstance(self.error(call), EmbedderUnavailable)
        for left in (job, replace(job, extra={})):
            self.assertIs(self.batch.discard(left, key=None), False)
        self.assertEqual(self.server.requests, [])

    def test_a_job_over_the_limits_is_refused_before_anything_is_sent(self):
        limits = replace(self.batch.limits, max_inputs=2)
        self.assertEqual(self.error(lambda: self.submit(inputs_for("abc"), self.make(limits=limits))).code, "batch_too_large")
        limits = replace(self.batch.limits, max_bytes=300)
        self.assertEqual(self.error(lambda: self.submit(inputs_for(["a" * 400]), self.make(limits=limits))).code,
                         "batch_too_large")
        self.assertEqual(self.server.requests, [])

    def test_inputs_that_name_no_job_are_refused_before_anything_is_sent(self):
        for name, inputs in {"none": [], "a long id": [BatchInput("x" * 65, "a")], "no id": [BatchInput("", "a")],
                             "an id twice": [BatchInput("x", "a"), BatchInput("x", "b")]}.items():
            with self.subTest(name), self.assertRaises(ValueError):
                self.batch.submit(inputs, spec=self.spec, key=KEY, job_id=JOB)
        self.assertEqual(self.server.requests, [])

    def test_a_model_of_another_vendor_is_unsupported(self):
        other = ModelSpec(id="acme/embed-1", vendor="acme", name="embed-1", dims=DIMS, max_tokens=512)
        self.assertEqual(self.error(lambda: self.submit(spec=other)).code, "unsupported_model")
        self.assertEqual(self.server.requests, [])

    def test_the_upload_is_tried_again_only_after_a_rate_limit(self):
        # Any other failure may have left a file: a second upload would leave one that nobody names.
        down = EmbeddingError("unavailable", f"{self.name}: ReadTimeout", retriable=True)
        for answer in (http(500), http(503), down, http(200, {}), HttpResponse(200, b"<html>")):
            with self.subTest(answer=getattr(answer, "status", "timeout")):
                since = len(self.server.requests)
                self.server.fail_next(answer)
                self.assertTrue(self.error(self.submit).unsure)
                self.assertEqual(self.calls(since), [("POST", "/v1/files")])
        since = len(self.server.requests)
        self.server.fail_next(http(429))
        self.submit()
        self.assertEqual(self.calls(since), [("POST", "/v1/files")] * 2 + [("POST", "/v1/batches")])

    def test_only_a_refusal_says_that_nothing_was_made(self):
        for answers, unsure in (([http(401)], False), ([http(400)], False), ([http(429)] * 3, False), ([http(503)], True),
                                ([OSError("reset")], None)):
            with self.subTest(answer=str(answers[0])[:30]):
                self.server.fail_next(*answers)
                if unsure is None:
                    self.assertRaises(OSError, self.submit)
                else:
                    self.assertIs(self.error(self.submit).unsure, unsure)
        # The batch is refused, and its file cannot be deleted.
        self.server.fail_next(http(200, {"id": "file-9"}), http(400), http(401))
        self.assertTrue(self.error(self.submit).unsure)

    def nameless(self, job_id=JOB, key=KEY):
        """A job whose submit had no answer."""
        return BatchJob(self.name, job_id, self.spec.id, NOW, len(TEXTS), {EXTRA_ACCOUNT: key_mark(job_id, key)})

    def test_that_nothing_is_listed_proves_nothing_to_another_key_than_the_one_it_was_sent_with(self):
        sink = self.sink()
        self.assertIs(self.batch.discard(self.nameless(), key=KEY), True)
        for job in (self.nameless(key="vk-of-another-account"), self.nameless(key=None), self.nameless(key=""),
                    replace(self.nameless(), extra={})):
            self.assertIs(self.batch.discard(job, key=KEY), False)
        self.assertEqual(self.discards(sink, code="not_listed"), 4)
        # What is found under its name is the job's, whatever key finds it.
        self.submit()
        self.batch.discard(self.nameless(key="an earlier key of this account"), key=KEY)
        self.server.settle("batch-1")
        self.assertIs(self.batch.discard(self.nameless(key="an earlier key of this account"), key=KEY), True)
        self.assertEqual(self.server.files, {})

    def test_a_submit_whose_answers_were_lost_is_discarded_by_name(self):
        """Whatever the vendor made of it before the connection broke."""
        lost = EmbeddingError("unavailable", f"{self.name}: ReadTimeout", retriable=True)
        nameless = self.nameless()

        class Lossy:
            """The vendor does what it is asked; the answer to `path` is lost."""
            def __init__(self, server, path):
                self.server, self.path = server, path

            def request(self, vendor, method, path, **kwargs):
                answer = self.server.request(vendor, method, path, **kwargs)
                if (method, path) == ("POST", self.path):
                    raise lost
                return answer

        for path in ("/v1/files", "/v1/batches"):
            with self.subTest(lost=path):
                self.setUp()
                other = self.submit(job_id="another job")
                self.assertTrue(self.error(lambda: self.submit(batch=self.make(Lossy(self.server, path)))).unsure)
                left = {name for name in self.server.names.values()} - {file_name("another job")}
                self.assertEqual(left, {file_name(JOB)})
                running = path == "/v1/batches"
                self.assertIs(self.batch.discard(nameless, key=KEY), not running)
                self.server.settle("batch-2") if running else None
                self.assertIs(self.batch.discard(nameless, key=KEY), True)
                self.assertEqual(set(self.server.files), {other.extra["input_file_id"]})
                self.assertEqual([batch["status"] for batch in self.server.batches.values()],
                                 ["validating"] + ["cancelled"] * running)

    def test_a_name_that_is_not_on_the_vendors_page_is_not_taken_for_gone(self):
        sink = self.sink()
        self.submit()
        nameless = self.nameless()
        self.server.page = 3
        for n in range(4):
            self.submit(job_id=f"later {n}")
        self.assertIs(self.batch.discard(nameless, key=KEY), False)
        self.assertEqual(self.discards(sink, code="not_listed"), 1)
        self.assertEqual(self.server.batches["batch-1"]["status"], "validating")
        self.server.page = 20
        self.batch.discard(nameless, key=KEY)
        self.server.settle("batch-1")
        self.assertIs(self.batch.discard(nameless, key=KEY), True)
        self.assertEqual(len(self.server.files), 4)
        for body in ({}, {"data": None}, {"data": "x"}, []):
            with self.subTest(body=body):
                self.server.fail_next(http(200, body))
                self.assertIs(self.batch.discard(nameless, key=KEY), False)
        # A page that does not say whether it is the last one is not taken for all there is.
        self.server.fail_next(http(200, {"data": []}), http(200, {"data": [None, "x", {}]}))
        self.assertIs(self.batch.discard(self.nameless("gone"), key=KEY), False)

    def test_a_job_of_another_account_is_not_taken_for_gone(self):
        """The customer has changed to a key of another account: it answers 404 for everything."""
        job = self.submit()
        self.server.finish(job.extra[EXTRA_BATCH])
        files, sink = set(self.server.files), self.sink()
        elsewhere = self.make(self.server_class(dims=DIMS, key="vk-of-another-account"))
        self.assertIs(elsewhere.discard(job, key="vk-of-another-account"), False)
        self.assertEqual((self.discards(sink, code="not_found"), set(self.server.files)), (1, files))
        self.assertIs(self.batch.discard(job, key=KEY), True)

    def test_creating_the_batch_is_tried_again_only_after_a_rate_limit(self):
        # Any other failure may have created it: a second batch would be embedded and billed again. No job names
        # the uploaded texts then, so they are deleted at once.
        down = EmbeddingError("unavailable", f"{self.name}: ReadTimeout", retriable=True)
        for answer, code in ((http(503), "unavailable"), (down, "unavailable")):
            with self.subTest(code=code, answer=type(answer).__name__):
                since = len(self.server.requests)
                self.server.files["file-9"] = b"{}"
                self.server.fail_next(http(200, {"id": "file-9"}), answer)
                self.assertEqual(self.error(self.submit).code, code)
                self.assertEqual(self.calls(since),
                                 [("POST", "/v1/files"), ("POST", "/v1/batches"), ("DELETE", "/v1/files/file-9")])
        self.assertEqual((self.server.batches, self.server.files), ({}, {}))
        since = len(self.server.requests)
        self.server.files["file-9"] = jsonl([self.expected_line("c", "text")])
        self.server.fail_next(http(200, {"id": "file-9"}), http(429))
        self.submit()
        self.assertEqual(self.calls(since), [("POST", "/v1/files")] + [("POST", "/v1/batches")] * 2)
        self.assertEqual(len(self.server.batches), 1)

    def test_a_file_that_cannot_be_deleted_does_not_hide_why_the_batch_was_not_created(self):
        self.server.fail_next(http(200, {"id": "file-9"}), http(400), http(401))
        self.assertEqual(self.error(self.submit).code, "bad_request")

    def test_a_refused_key_is_key_rejected_and_never_retried(self):
        error = self.error(lambda: self.submit(key="vk-other"))
        self.assertEqual((error.code, error.retriable, str(error)), ("key_rejected", False, f"{self.name} files: HTTP 401"))
        self.assertEqual(len(self.server.requests), 1)

    def test_an_id_that_is_not_a_plain_token_is_a_bad_response(self):
        for bad in (None, "", 7, "../batches", "file/1", "file 1", "a" * 129, "file-1\n", "caf\u00e9"):
            with self.subTest(file_id=bad):
                self.server.fail_next(http(200, {"id": bad}))
                self.assertEqual(self.error(self.submit).code, "bad_response")
            with self.subTest(job_id=bad):
                self.server.fail_next(http(200, {"id": "file-1"}), http(200, {"id": bad}))
                self.assertEqual(self.error(self.submit).code, "bad_response")
        for body in (b"", b"<html>", b"[1]", b"null"):
            with self.subTest(body=body):
                self.server.fail_next(HttpResponse(200, body))
                self.assertEqual(self.error(self.submit).code, "bad_response")

    # --- status --------------------------------------------------------------
    def test_the_vendors_states(self):
        job = self.submit()
        for status, state in {"validating": BatchState.QUEUED, "in_progress": BatchState.RUNNING,
                              "finalizing": BatchState.RUNNING, "cancelling": BatchState.RUNNING,
                              "completed": BatchState.COMPLETED, "failed": BatchState.FAILED,
                              "cancelled": BatchState.FAILED, "expired": BatchState.EXPIRED}.items():
            with self.subTest(status=status):
                self.server.batches[job.extra[EXTRA_BATCH]]["status"] = status
                self.assertIs(self.batch.status(job, key=KEY), state)

    def test_a_state_the_vendor_never_named_is_a_bad_response(self):
        job = self.submit()
        for status in ("paused", "", None, 3, ["completed"]):
            with self.subTest(status=status):
                self.server.batches[job.extra[EXTRA_BATCH]]["status"] = status
                self.assertEqual(self.error(lambda: self.batch.status(job, key=KEY)).code, "bad_response")

    def test_a_job_that_is_not_this_vendors_or_has_no_plain_id_sends_nothing(self):
        ours = BatchJob(self.name, "batch-1", "m", NOW, 1)
        for job in (BatchJob("acme", "batch-1", "m", NOW, 1, {EXTRA_BATCH: "batch-1"}), ours,
                    *(replace(ours, extra={EXTRA_BATCH: bad}) for bad in ("../files", "batch-1/cancel", "", None, 7))):
            for call in (self.batch.status, self.batch.cancel, lambda j, key: list(self.batch.results(j, key=key))):
                with self.subTest(job=dict(job.extra)), self.assertRaises(ValueError):
                    call(job, key=KEY)
        self.assertEqual(self.server.requests, [])

    # --- results -------------------------------------------------------------
    def test_results_are_matched_by_custom_id_whatever_their_order(self):
        inputs = inputs_for(TEXTS)
        job = self.submit(inputs)
        self.server.finish(job.extra[EXTRA_BATCH], tokens=7)
        read = list(self.batch.results(job, key=KEY))
        self.assertEqual([r.custom_id for r in read], [i.custom_id for i in reversed(inputs)])
        for result in read:
            text = TEXTS[int(result.custom_id.split("-")[1])]
            self.assertAlmostEqual(cosine(result.vector, hash_vector(text, DIMS)), 1.0, places=9)
            self.assertEqual((result.error, result.tokens), (None, 7))

    def test_a_request_the_vendor_refused_is_that_inputs_error(self):
        job = self.submit()
        leaky = {"error": {"message": f"too long: {NOTE}", "code": "context_length_exceeded"}}
        self.server.finish(job.extra[EXTRA_BATCH], errors={
            "c-0": ({"status_code": 400, "request_id": "r", "body": leaky}, None),
            "c-1": ({"status_code": 500, "message": "Internal Server Error"}, None),
            "c-2": (None, {"code": "batch_expired", "message": NOTE}),
            "c-3": (None, {"code": f"Refused: {NOTE}", "message": NOTE}),
        })
        results = self.results(job)
        self.assertEqual({k: r.error for k, r in results.items()},
                         {"c-0": "http_400", "c-1": "http_500", "c-2": "batch_expired", "c-3": "failed", "c-4": None})
        self.assertEqual([k for k, r in results.items() if r.vector is not None], ["c-4"])
        self.assertNotIn("patient", repr(results))

    def test_a_job_whose_every_request_failed_has_only_an_error_file(self):
        job = self.submit()
        self.server.finish(job.extra[EXTRA_BATCH], reached=0)
        self.assertIsNone(self.server.batches[job.extra[EXTRA_BATCH]]["output_file_id"])
        self.assertIs(self.batch.status(job, key=KEY), BatchState.COMPLETED)
        self.assertEqual({r.error for r in self.results(job).values()}, {"batch_expired"})

    def test_an_expired_jobs_finished_requests_can_be_read(self):
        job = self.submit()
        self.server.finish(job.extra[EXTRA_BATCH], "expired", reached=2)
        self.assertEqual({k for k, r in self.results(job).items() if r.vector is not None}, {"c-0", "c-1"})

    def test_a_completed_job_without_a_file_is_a_bad_response_not_no_results(self):
        job = self.submit()
        batch = self.server.batches[job.extra[EXTRA_BATCH]]
        for empty in (None, ""):
            with self.subTest(empty=empty):
                batch.update(status="completed", output_file_id=empty, error_file_id=empty)
                self.assertEqual(self.error(lambda: self.results(job)).code, "bad_response")
        del batch["output_file_id"], batch["error_file_id"]
        self.assertEqual(self.error(lambda: self.results(job)).code, "bad_response")

    def test_a_file_id_that_is_not_a_plain_token_is_never_requested(self):
        job = self.submit()
        self.server.batches[job.extra[EXTRA_BATCH]].update(status="completed", output_file_id="../batches/batch-2")
        since = len(self.server.requests)
        self.assertEqual(self.error(lambda: self.results(job)).code, "bad_response")
        self.assertEqual(self.calls(since), [("GET", f"/v1/batches/{job.extra[EXTRA_BATCH]}")])

    def test_a_line_that_names_no_request_is_skipped_and_counted(self):
        sink = metrics.MemorySink()
        metrics.set_sink(sink, strict=True)
        self.addCleanup(metrics.set_sink, metrics.NullSink())
        job = self.submit()
        self.server.finish(job.extra[EXTRA_BATCH])
        output = self.server.batches[job.extra[EXTRA_BATCH]]["output_file_id"]
        self.server.files[output] = b'not json\n[1]\n{"custom_id": 5}\n\n\xff\xfe\n' + self.server.files[output]
        self.assertEqual(len(self.results(job)), len(TEXTS))
        self.assertEqual(sink.total(metrics.ADAPTER_ERRORS, adapter=f"{self.name}_batch", code="bad_line"), 4)

    def test_a_file_download_that_redirects_is_an_error_of_its_own(self):
        job = self.submit()
        self.server.finish(job.extra[EXTRA_BATCH])
        described = http(200, self.server.batches[job.extra[EXTRA_BATCH]])
        self.server.fail_next(described, HttpResponse(302, b"", {"location": "https://files.example/x"}))
        since = len(self.server.requests)
        error = self.error(lambda: self.results(job))
        self.assertEqual((error.code, error.retriable, str(error)), ("redirected", False, f"{self.name} files: HTTP 302"))
        self.assertEqual(len(self.server.requests) - since, 2)

    def test_reading_is_tried_again_after_a_server_error(self):
        job = self.submit()
        self.server.finish(job.extra[EXTRA_BATCH])
        self.server.fail_next(http(500))
        self.assertIs(self.batch.status(job, key=KEY), BatchState.COMPLETED)
        self.server.fail_next(http(502))
        self.assertEqual(len(self.results(job)), len(TEXTS))

    # --- cancel --------------------------------------------------------------
    def test_cancel_asks_the_vendor(self):
        job = self.submit()
        self.server.run(job.extra[EXTRA_BATCH])
        since = len(self.server.requests)
        self.batch.cancel(job, key=KEY)
        self.assertEqual(self.calls(since), [("POST", f"/v1/batches/{job.extra[EXTRA_BATCH]}/cancel")])
        self.assertEqual(self.server.batches[job.extra[EXTRA_BATCH]]["status"], "cancelling")

    def test_a_refusal_to_cancel_a_job_that_goes_on_is_an_error(self):
        job = self.submit()
        self.server.batches[job.extra[EXTRA_BATCH]]["status"] = "finalizing"
        self.assertEqual(self.error(lambda: self.batch.cancel(job, key=KEY)).code, "bad_request")
        for status in ("cancelling", "cancelled", "completed", "failed", "expired"):
            with self.subTest(status=status):
                self.server.batches[job.extra[EXTRA_BATCH]]["status"] = status
                self.batch.cancel(job, key=KEY)

    def test_cancelling_a_job_the_vendor_does_not_know_is_an_error(self):
        job = BatchJob(self.name, JOB, self.spec.id, NOW, 1, {EXTRA_BATCH: "batch-404"})
        self.assertEqual(self.error(lambda: self.batch.cancel(job, key=KEY)).code, "not_found")
        self.server.fail_next(http(401))
        self.assertEqual(self.error(lambda: self.batch.cancel(job, key=KEY)).code, "key_rejected")

    # --- discard -------------------------------------------------------------
    def sink(self) -> metrics.MemorySink:
        sink = metrics.MemorySink()
        metrics.set_sink(sink, strict=True)
        self.addCleanup(metrics.set_sink, metrics.NullSink())
        return sink

    def discards(self, sink, name=metrics.ADAPTER_ERRORS, **labels) -> float:
        return sink.total(name, adapter=f"{self.name}_batch", operation="discard", **labels)

    def test_discard_deletes_the_input_the_output_and_the_error_file(self):
        job, other = self.submit(), self.submit()
        self.server.finish(job.extra[EXTRA_BATCH], reached=3)
        self.server.finish(other.extra[EXTRA_BATCH])
        self.results(job)
        batch = self.server.batches[job.extra[EXTRA_BATCH]]
        files = [batch[field] for field in ("input_file_id", "output_file_id", "error_file_id")]
        self.assertLessEqual(set(files), set(self.server.files))
        sink, since = self.sink(), len(self.server.requests)
        self.batch.discard(job, key=KEY)
        self.assertEqual(self.calls(since), [("GET", f"/v1/batches/{job.extra[EXTRA_BATCH]}")] +
                         [("DELETE", f"/v1/files/{file_id}") for file_id in files])
        self.assertEqual(self.server.requests[-1]["headers"], {"Authorization": f"Bearer {KEY}"})
        self.assertEqual(len(self.server.files), 2)
        self.assertEqual((self.discards(sink, metrics.ADAPTER_CALLS), self.discards(sink)), (3, 0))
        self.batch.discard(job, key=KEY)
        self.assertEqual(self.discards(sink), 0)
        self.assertEqual(len(self.results(other)), len(TEXTS))

    def test_no_other_call_deletes_a_jobs_files(self):
        job = self.submit()
        self.batch.status(job, key=KEY)
        self.server.finish(job.extra[EXTRA_BATCH], reached=3)
        for _ in range(2):
            self.results(job)
        self.batch.cancel(job, key=KEY)
        self.assertNotIn("DELETE", {method for method, _ in self.calls()})

    def test_a_deletion_the_vendor_refuses_is_counted_and_not_raised(self):
        down = EmbeddingError("unavailable", f"{self.name}: ReadTimeout", retriable=True)
        for answers, code in (([http(401)], "key_rejected"), ([http(400)], "bad_request"), ([http(503)] * 3, "unavailable"),
                              ([down] * 3, "unavailable"), ([http(200, {"deleted": False})], "bad_response"),
                              ([HttpResponse(200, b"<html>")], "bad_response"), ([OSError("reset")], "OSError")):
            with self.subTest(code=code, answer=str(answers[0])[:40]):
                job = self.submit()
                self.server.finish(job.extra[EXTRA_BATCH])
                sink = self.sink()
                self.server.fail_next(http(200, self.server.batches[job.extra[EXTRA_BATCH]]), *answers)
                self.assertIs(self.batch.discard(job, key=KEY), False)
                self.assertEqual((self.discards(sink), self.discards(sink, code=code)), (1, 1))
                # The input's deletion failed; the output's still went ahead.
                self.assertIn(self.server.batches[job.extra[EXTRA_BATCH]]["input_file_id"], self.server.files)
                self.assertNotIn(self.server.batches[job.extra[EXTRA_BATCH]]["output_file_id"], self.server.files)

    def test_the_input_is_deleted_when_the_batch_cannot_be_read(self):
        for answers in ([http(503)] * 3, [http(404)], [HttpResponse(200, b"no")]):
            with self.subTest(answer=answers[0].status):
                job = self.submit()
                self.server.fail_next(*answers)
                self.assertIs(self.batch.discard(job, key=KEY), False)
                self.assertNotIn(job.extra["input_file_id"], self.server.files)

    def test_discard_of_a_job_or_a_file_that_has_no_plain_id_deletes_nothing(self):
        sink = self.sink()
        for job in (BatchJob("acme", "batch-1", "m", NOW, 1, {EXTRA_BATCH: "batch-1", "input_file_id": "file-1"}),
                    BatchJob("acme", JOB, "m", NOW, 1),
                    BatchJob(self.name, JOB, "m", NOW, 1, {EXTRA_BATCH: "../files", "input_file_id": "file-1"})):
            self.assertIs(self.batch.discard(job, key=KEY), False)
        self.assertEqual(self.server.requests, [])
        self.assertEqual(self.discards(sink, code="ValueError"), 3)
        job = replace(self.submit(), extra={EXTRA_BATCH: "batch-1", "input_file_id": "../batches/batch-1"})
        self.server.batches[job.extra[EXTRA_BATCH]]["output_file_id"] = "file/../x"
        self.batch.discard(job, key=KEY)
        self.assertNotIn("DELETE", {method for method, _ in self.calls()})

    def test_a_result_file_that_is_gone_has_no_results_and_is_counted(self):
        job = self.submit()
        self.server.finish(job.extra[EXTRA_BATCH], reached=3)
        self.batch.discard(job, key=KEY)
        sink = self.sink()
        self.assertEqual(self.results(job), {})
        self.assertEqual(sink.total(metrics.ADAPTER_ERRORS, operation="results", code="results_gone"), 2)

    # --- construction --------------------------------------------------------
    def test_the_limits_name_the_vendors_window(self):
        self.assertEqual(f"{int(self.batch.limits.completion_window_hours)}h", self.window)
        for limits in (BatchLimits(10, 10, 0), BatchLimits(10, 10, 1.5), BatchLimits(0, 10, 12), BatchLimits(10, 0, 12)):
            with self.subTest(limits=limits), self.assertRaises(ValueError):
                self.make(limits=limits)

    def test_a_job_of_vectors_at_the_widest_model_fits_the_default_response_cap(self):
        from encoding_library.core.net.safe_client import DEFAULT_MAX_RESPONSE_BYTES

        # A number of an answer is at most 24 characters (a double's shortest form) and a comma.
        line = 25 * self.widest + 1024
        self.assertLess(line * self.batch.limits.max_inputs, DEFAULT_MAX_RESPONSE_BYTES)

    # --- what is observed ----------------------------------------------------
    def test_every_call_and_failure_is_counted(self):
        sink = metrics.MemorySink()
        metrics.set_sink(sink, strict=True)
        self.addCleanup(metrics.set_sink, metrics.NullSink())
        adapter = f"{self.name}_batch"
        job = self.submit()
        self.batch.status(job, key=KEY)
        self.server.finish(job.extra[EXTRA_BATCH])
        self.results(job)
        self.batch.cancel(job, key=KEY)
        for operation in ("submit", "status", "results", "cancel"):
            self.assertEqual(sink.total(metrics.ADAPTER_CALLS, adapter=adapter, operation=operation), 1, operation)
        self.assertEqual(sink.total(metrics.ADAPTER_ERRORS), 0)
        self.server.fail_next(http(401), http(401))
        self.error(self.submit)
        self.error(lambda: self.results(job))
        for operation in ("submit", "results"):
            self.assertEqual(
                sink.total(metrics.ADAPTER_ERRORS, adapter=adapter, operation=operation, code="key_rejected"), 1)

    def test_a_reader_that_stops_early_is_not_a_failure(self):
        sink = metrics.MemorySink()
        metrics.set_sink(sink, strict=True)
        self.addCleanup(metrics.set_sink, metrics.NullSink())
        job = self.submit()
        self.server.finish(job.extra[EXTRA_BATCH])
        reader = self.batch.results(job, key=KEY)
        next(reader)
        reader.close()
        self.assertEqual(sink.total(metrics.ADAPTER_ERRORS), 0)

    def test_nothing_of_the_text_the_key_or_the_answer_is_logged_or_raised(self):
        records: list[logging.LogRecord] = []

        class Keep(logging.Handler):
            def emit(self, record):
                records.append(record)

        handler = Keep(level=logging.DEBUG)
        root = logging.getLogger()
        level = root.level
        root.addHandler(handler)
        root.setLevel(logging.DEBUG)
        leaky = {"error": {"message": f"key {KEY} refused for: {NOTE}"}}
        raised = []
        try:
            job = self.submit(inputs_for([NOTE]))
            self.server.finish(job.extra[EXTRA_BATCH])
            self.results(job)
            for status in (400, 401, 429, 500):
                self.server.fail_next(*[http(status, leaky)] * 3)
                raised.append(str(self.error(lambda: self.submit(inputs_for([NOTE])))))
                self.server._script.clear()
        finally:
            root.removeHandler(handler)
            root.setLevel(level)
        logged = "\n".join(logging.Formatter("%(name)s %(message)s").format(r) for r in records)
        self.assertIn("(code rate_limited)", logged)
        for secret in (KEY, "patient", "Bearer"):
            self.assertNotIn(secret, logged)
            self.assertNotIn(secret, " ".join(raised))


class VoyageBatchTest(HostedBatchContract, unittest.TestCase):
    server_class = FakeVoyageBatches
    batch_class = VoyageBatch
    spec = ModelSpec(id="voyage/voyage-4-large", vendor="voyage", name="voyage-4-large", dims=DIMS, max_tokens=32_000)
    name = "voyage"
    window = "12h"
    widest = 2048

    def expected_line(self, custom_id, text):
        return {"custom_id": custom_id, "body": {"input": [text]}}

    def expected_batch(self, file_id):
        return {"endpoint": "/v1/embeddings", "completion_window": "12h", "input_file_id": file_id,
                "request_params": {"model": "voyage-4-large", "input_type": "document"}}


class VoyageContextualBatchTest(unittest.TestCase):
    SPEC = ModelSpec(id="voyage/voyage-context-4", vendor="voyage", name="voyage-context-4", dims=DIMS, max_tokens=32_000,
                     contextual=True)
    FAILED = ({"status_code": 500, "message": "Internal Server Error"}, None)
    # 31 chunks of 4,000 bytes: seven to a context of 32,000 bytes, and a new one at the 26th chunk.
    LONG = tuple(f"{n:04d} " * 800 for n in range(31))
    WINDOWS = [(0, 7), (7, 7), (14, 7), (21, 4), (25, 6)]

    def setUp(self):
        self.server = FakeVoyageBatches(dims=DIMS, key=KEY)
        self.batch = VoyageBatch(self.server, clock=lambda: NOW, backoff=0, tokens=token_bound)

    def submit(self, *documents, spec=None) -> BatchJob:
        inputs = [item for group, texts in documents for item in inputs_for(texts, group, group)]
        return self.batch.submit(inputs, spec=spec or self.SPEC, key=KEY, job_id=JOB)

    def results(self, job) -> dict:
        read = list(VoyageBatch(self.server, backoff=0).results(BatchJob(**asdict(job)), key=KEY))
        by_place = {(r.custom_id, r.index): r for r in read}
        self.assertEqual(len(by_place), len(read))
        return by_place

    def test_the_request_is_a_line_per_document_at_the_contextual_endpoint(self):
        job = self.submit(("doc-a", TEXTS[:3]), ("doc-b", TEXTS[3:4]))
        self.assertEqual(self.server.lines(job.extra[EXTRA_BATCH]), [
            {"custom_id": "doc-a~0~3~3", "body": {"inputs": [list(TEXTS[:3])]}},
            {"custom_id": "doc-b~0~1~1", "body": {"inputs": [list(TEXTS[3:4])]}}])
        self.assertEqual(self.server.requests[1]["json"], {
            "endpoint": "/v1/contextualizedembeddings", "completion_window": "12h", "input_file_id": "file-1",
            "request_params": {"model": "voyage-context-4", "input_type": "document"}, **METADATA})
        self.assertEqual((job.input_count, dict(job.extra)),
                         (4, {"batch_id": "batch-1", "input_file_id": "file-1", "endpoint": "/v1/contextualizedembeddings"}))

    def test_the_spec_says_what_is_contextual_not_the_models_name(self):
        plain = self.submit(("doc-a", TEXTS[:2]), spec=replace(self.SPEC, contextual=False))
        self.assertEqual(self.server.batches[plain.extra[EXTRA_BATCH]]["endpoint"], "/v1/embeddings")
        named = self.submit(("doc-a", TEXTS[:2]), spec=replace(self.SPEC, id="voyage/x", name="x"))
        self.assertEqual(self.server.batches[named.extra[EXTRA_BATCH]]["endpoint"], "/v1/contextualizedembeddings")

    def test_blank_chunks_and_the_models_prefix_go_out_as_in_a_sync_call(self):
        job = self.submit(("doc-a", ["", "alpha"]), spec=replace(self.SPEC, document_prefix="passage: "))
        self.assertEqual(self.server.lines(job.extra[EXTRA_BATCH])[0]["body"], {"inputs": [["passage: ", "passage: alpha"]]})
        job = self.submit(("doc-a", ["", "alpha"]))
        self.assertEqual(self.server.lines(job.extra[EXTRA_BATCH])[0]["body"], {"inputs": [[" ", "alpha"]]})

    def test_a_long_document_is_cut_into_windows_of_whole_chunks_as_a_sync_call_cuts_it(self):
        job = self.submit(("doc-a", self.LONG), ("doc-b", TEXTS[:1]))
        lines = self.server.lines(job.extra[EXTRA_BATCH])
        self.assertEqual([line["custom_id"] for line in lines],
                         [f"doc-a~{start}~{count}~31" for start, count in self.WINDOWS] + ["doc-b~0~1~1"])
        windows = [line["body"]["inputs"][0] for line in lines[:-1]]
        self.assertEqual([text for window in windows for text in window], list(self.LONG))

        sent = []

        class Sync:
            def request(self, vendor, method, path, *, json=None, **kwargs):
                sent.extend(json["inputs"])
                rows = [[{"index": n, "embedding": [1.0] * DIMS} for n in range(len(d))] for d in json["inputs"]]
                return http(200, {"data": [{"index": i, "data": row} for i, row in enumerate(rows)]})

        VoyageVendor(Sync(), tokens=token_bound).embed(self.LONG, spec=self.SPEC, key=KEY, groups=[len(self.LONG)])
        self.assertEqual(sent, windows)

        self.server.finish(job.extra[EXTRA_BATCH], tokens=5)
        results = self.results(job)
        expected = hash_vectors(self.LONG, self.SPEC, [count for _, count in self.WINDOWS])
        for n, vector in enumerate(expected):
            self.assertAlmostEqual(cosine(results[("doc-a", n)].vector, vector), 1.0, places=9)
        self.assertEqual(len(results), 32)
        self.assertEqual(sum(r.tokens for r in results.values()), 32 * 5)

    def test_the_windows_are_the_lambdas_plan(self):
        for count in (1, 24, 25, 26, 50, 60):
            with self.subTest(count=count):
                chunks = [f"chunk {n}" for n in range(count)]
                job = self.submit(("doc-a", chunks))
                self.assertEqual([line["body"]["inputs"] for line in self.server.lines(job.extra[EXTRA_BATCH])],
                                 [[chunks[i:i + 25]] for i in range(0, count, 25)])

    def test_a_window_the_vendor_refuses_is_the_documents_error_and_is_not_sent_again(self):
        job = self.submit(("doc-a", self.LONG))
        since = len(self.server.requests)
        self.server.finish(job.extra[EXTRA_BATCH], errors={"doc-a~0~7~31": ({"status_code": 400, "body": {}}, None)})
        self.assertEqual({k: r.error for k, r in self.results(job).items()}, {("doc-a", None): "http_400"})
        self.assertNotIn("POST", {r["method"] for r in self.server.requests[since:]})

    def test_a_failed_line_fails_its_whole_document_and_no_other(self):
        long_b = tuple(reversed(self.LONG))
        for failed in ("doc-a~0~7~31", "doc-a~14~7~31", "doc-a~25~6~31"):
            with self.subTest(failed=failed):
                job = self.submit(("doc-a", self.LONG), ("doc-b", long_b), ("doc-c", TEXTS))
                self.server.finish(job.extra[EXTRA_BATCH], errors={failed: self.FAILED}, tokens=5)
                results = self.results(job)
                error = results.pop(("doc-a", None))
                self.assertEqual((error.error, error.vector, error.tokens),
                                 ("http_500", None, 5 * (31 - int(failed.split("~")[2]))))
                self.assertEqual(sorted(results), [("doc-b", n) for n in range(31)] + [("doc-c", n) for n in range(5)])

    def test_a_document_that_lost_a_window_is_one_error_not_the_others_vectors(self):
        job = self.submit(("doc-a", self.LONG), ("doc-c", TEXTS))
        self.server.finish(job.extra[EXTRA_BATCH], lost=("doc-a~14~7~31",))
        results = self.results(job)
        self.assertEqual(results.pop(("doc-a", None)).error, "incomplete")
        self.assertEqual(sorted(results), [("doc-c", n) for n in range(5)])

    def test_a_window_that_comes_back_twice_does_not_stand_for_another(self):
        job = self.submit(("doc-a", self.LONG))
        self.server.finish(job.extra[EXTRA_BATCH], lost=("doc-a~0~7~31",))
        output = self.server.batches[job.extra[EXTRA_BATCH]]["output_file_id"]
        self.server.files[output] += self.server.files[output]
        self.assertEqual({k: r.error for k, r in self.results(job).items()}, {("doc-a", None): "incomplete"})
        job = self.submit(("doc-b", self.LONG))
        self.server.finish(job.extra[EXTRA_BATCH], tokens=5)
        output = self.server.batches[job.extra[EXTRA_BATCH]]["output_file_id"]
        lines = self.server.files[output].splitlines(keepends=True)
        self.server.files[output] = b"".join([lines[0], *lines])
        results = self.results(job)
        self.assertEqual((sorted(results), sum(r.tokens for r in results.values())),
                         ([("doc-b", n) for n in range(31)], 31 * 5))

    def test_an_answer_with_other_vectors_than_the_window_has_chunks_is_the_documents_error(self):
        def without_the_first(rows):
            rows.pop()

        def without_the_last(rows):
            rows.pop(0)

        def repeated(rows):
            rows[0]["index"] = rows[1]["index"]

        def zeroed(rows):
            rows[0]["embedding"] = [0.0] * DIMS

        for change in (without_the_first, without_the_last, repeated, zeroed):
            with self.subTest(change.__name__):
                job = self.submit(("doc-a", TEXTS))
                self.server.finish(job.extra[EXTRA_BATCH])
                output = self.server.batches[job.extra[EXTRA_BATCH]]["output_file_id"]
                line = json.loads(self.server.files[output])
                change(line["response"]["body"]["data"][0]["data"])
                self.server.files[output] = jsonl([line])
                result, = self.results(job).values()
                self.assertEqual((result.custom_id, result.index, result.error, result.vector),
                                 ("doc-a", None, "bad_response", None))
                self.assertEqual(result.tokens, 3 * len(TEXTS))

    def test_an_expired_window_and_a_refused_one_name_the_documents_error(self):
        job = self.submit(("doc-a", self.LONG))
        self.server.finish(job.extra[EXTRA_BATCH], "expired", reached=2)
        self.assertEqual([(r.custom_id, r.index, r.error) for r in self.results(job).values()],
                         [("doc-a", None, "batch_expired")])

    def test_inputs_that_name_no_document_are_refused_before_anything_is_sent(self):
        split = [BatchInput("1", "a", "doc-a"), BatchInput("2", "b", "doc-b"), BatchInput("3", "c", "doc-a")]
        for name, inputs in {"a group in two places": split, "a long group": [BatchInput("1", "a", "g" * 41)],
                             "an empty group": [BatchInput("1", "a", "")],
                             "a custom id that reads as a window": [BatchInput("doc-a~0~1~2", "a")]}.items():
            with self.subTest(name), self.assertRaises(ValueError):
                self.batch.submit(inputs, spec=self.SPEC, key=KEY, job_id=JOB)
        self.assertEqual(self.server.requests, [])

    def test_a_windows_id_is_at_most_64_characters_and_reads_back(self):
        for group in ("g" * GROUP_ID_CHARS, "a~1~2~3", "~", "line\nbreak~", "\u0663~1"):
            window = Window(group, 9_999_998, 1, 9_999_999)
            with self.subTest(group=group):
                self.assertLessEqual(len(window.custom_id), 64)
                self.assertEqual(window_of(window.custom_id), window)
        for custom_id in ("", "doc", "doc~1~2", "~1~2~3", "doc~1~2~x", "doc~1~2~-3", "doc~\u0661~2~3", "doc~1~2~3\n"):
            with self.subTest(custom_id=custom_id):
                self.assertIsNone(window_of(custom_id))

    def test_the_line_size_a_split_counts_is_never_under_the_line(self):
        for texts in (["a"], ["", "b"], ['q"\\\n\x00\u2028' * 50] * 3):
            for group in ("g", "\u4e2d" * GROUP_ID_CHARS):
                inputs = inputs_for(texts, "c", group)
                with self.subTest(texts=len(texts), group=group[:1]):
                    job = self.batch.submit(inputs, spec=self.SPEC, key=KEY, job_id=JOB)
                    self.assertLessEqual(len(self.server.files[job.extra["input_file_id"]]) + 1, sum(map(line_bytes, inputs)))


class VoyageBatchParityTest(unittest.TestCase):
    """The requests and the reading of utils.voyage_batch, the earlier client."""

    MODEL = "voyage-4-large"
    SPEC = ModelSpec(id=f"voyage/{MODEL}", vendor="voyage", name=MODEL, dims=DIMS, max_tokens=32_000)

    def setUp(self):
        try:
            from encoding_library.utils import voyage_batch
        except ImportError as e:
            self.skipTest(f"the earlier API's dependencies are not installed: {e}")
        self.old = voyage_batch

    def test_the_file_and_the_batch_are_the_earlier_ones(self):
        posts = []

        class Answer:
            def __init__(self, body):
                self._body = body
                self.text = ""

            def raise_for_status(self):
                pass

            def json(self):
                return self._body

        def post(url, **kwargs):
            posts.append({"url": url, **kwargs})
            return Answer({"id": "file-1" if url.endswith("/files") else "batch-1"})

        content = self.old.build_embeddings_jsonl([{"data_chunks": list(TEXTS)}], self.MODEL)
        with mock.patch.object(self.old.requests, "post", post):
            file_id = self.old.upload_batch_file(content, KEY)
            self.old.create_batch(file_id, self.MODEL, KEY)

        server = FakeVoyageBatches(dims=DIMS, key=KEY)
        VoyageBatch(server).submit([BatchInput(f"b0c{n}", text) for n, text in enumerate(TEXTS)], spec=self.SPEC, key=KEY,
                                   job_id=JOB)
        for old, new in zip(posts, server.requests):
            self.assertEqual(old["url"], "https://api.voyageai.com" + new["path"])
            self.assertEqual(old["headers"]["Authorization"], new["headers"]["Authorization"])
            self.assertEqual(old.get("data"), new["data"])
            self.assertEqual({**old["json"], **METADATA} if "json" in old else None, new["json"])
        _, old_file, old_type = posts[0]["files"]["file"]
        _, new_file, new_type = server.requests[0]["files"]["file"]
        self.assertEqual(old_type, new_type)
        self.assertEqual([json.loads(line) for line in old_file.split(b"\n")],
                         [json.loads(line) for line in new_file.split(b"\n")])

    def test_a_contextual_document_is_the_earlier_line_and_batch(self):
        model = "voyage-context-4"
        spec = replace(self.SPEC, id=f"voyage/{model}", name=model, contextual=True)
        posts = []

        def post(url, **kwargs):
            posts.append(kwargs)
            return mock.Mock(json=lambda: {"id": "batch-1"})

        with mock.patch.object(self.old.requests, "post", post):
            self.old.create_batch("file-1", model, KEY)
        old_line = json.loads(self.old.build_embeddings_jsonl([{"data_chunks": list(TEXTS)}], model))
        server = FakeVoyageBatches(dims=DIMS, key=KEY)
        batch = VoyageBatch(server)
        job = batch.submit(inputs_for(TEXTS, "c", "b0"), spec=spec, key=KEY, job_id=JOB)
        new_line, = server.lines(job.extra[EXTRA_BATCH])
        self.assertEqual(old_line["body"], new_line["body"])
        self.assertEqual({**posts[0]["json"], **METADATA}, server.requests[1]["json"])

        server.finish(job.extra[EXTRA_BATCH], tokens=5)
        output = server.files[server.batches[job.extra[EXTRA_BATCH]]["output_file_id"]].decode("utf-8")
        old_vectors, _ = self.old.parse_batch_results_itemized(output.replace("b0~0~5~5", "b0"))
        new = {f"{r.custom_id}c{r.index}": r.vector for r in batch.results(job, key=KEY)}
        self.assertEqual(set(new), set(old_vectors))
        for name, vector in old_vectors.items():
            self.assertAlmostEqual(cosine(vector, new[name]), 1.0, places=9)

    def test_an_output_file_is_read_to_the_same_vectors_and_tokens(self):
        server = FakeVoyageBatches(dims=DIMS, key=KEY)
        batch = VoyageBatch(server)
        job = batch.submit([BatchInput(f"b0c{n}", text) for n, text in enumerate(TEXTS)], spec=self.SPEC, key=KEY,
                           job_id=JOB)
        server.finish(job.extra[EXTRA_BATCH], tokens=5)
        output = server.files[server.batches[job.extra[EXTRA_BATCH]]["output_file_id"]].decode("utf-8")
        old_vectors, per_item = self.old.parse_batch_results_itemized(output)
        new = {r.custom_id: r for r in batch.results(job, key=KEY)}
        self.assertEqual(set(new), set(old_vectors))
        for custom_id, vector in old_vectors.items():
            self.assertAlmostEqual(cosine(vector, new[custom_id].vector), 1.0, places=9)
        self.assertEqual((sum(r.tokens for r in new.values()), len(new)), per_item[0])


class OpenAIBatchTest(HostedBatchContract, unittest.TestCase):
    server_class = FakeOpenAIBatches
    batch_class = OpenAIBatch
    spec = ModelSpec(id="openai/text-embedding-3-small", vendor="openai", name="text-embedding-3-small", dims=DIMS,
                     max_tokens=8191)
    name = "openai"
    window = "24h"
    widest = 3072

    def expected_line(self, custom_id, text):
        return {"custom_id": custom_id, "method": "POST", "url": "/v1/embeddings",
                "body": {"model": "text-embedding-3-small", "input": text, "encoding_format": "float"}}

    def expected_batch(self, file_id):
        return {"input_file_id": file_id, "endpoint": "/v1/embeddings", "completion_window": "24h"}

    def test_exhausted_credit_is_not_a_rate_limit_and_is_not_retried(self):
        self.server.fail_next(http(429, {"error": {"code": "insufficient_quota"}}))
        self.assertEqual(self.error(self.submit).code, "quota_exhausted")
        self.assertEqual(len(self.server.requests), 1)

    def test_a_contextual_model_is_unsupported(self):
        self.assertEqual(self.error(lambda: self.submit(spec=replace(self.spec, contextual=True))).code, "unsupported_model")
        self.assertEqual(self.server.requests, [])


class OverDirectTransportTest(unittest.TestCase):
    """The same job through the real HTTP client, up to the socket."""

    def run_job(self, server, batch_class, spec, base):
        from email import message_from_bytes

        import httpx

        from encoding_library.core.net.safe_client import DirectTransport

        urls = []

        def answer(request):
            request.read()
            urls.append((request.method, str(request.url)))
            kwargs = {}
            content_type = request.headers.get("content-type", "")
            if content_type.startswith("multipart/form-data"):
                form = message_from_bytes(b"Content-Type: " + content_type.encode() + b"\r\n\r\n" + request.content)
                fields = {part.get_param("name", header="content-disposition"): part for part in form.get_payload()}
                file = fields.pop("file")
                kwargs["files"] = {"file": (file.get_filename(), file.get_payload(decode=True), file.get_content_type())}
                kwargs["data"] = {name: part.get_payload() for name, part in fields.items()}
            elif request.content:
                kwargs["json"] = json.loads(request.content)
            headers = {"Authorization": request.headers["authorization"]}
            response = server.request(spec.vendor, request.method, request.url.path, headers=headers, **kwargs)
            return httpx.Response(response.status, content=response.content, headers=dict(response.headers))

        transport = DirectTransport({spec.vendor: base}, _transport=httpx.MockTransport(answer))
        self.addCleanup(transport.close)
        batch = batch_class(transport, backoff=0)
        job = batch.submit(inputs_for(TEXTS), spec=spec, key=KEY, job_id=JOB)
        self.assertIs(batch.status(job, key=KEY), BatchState.QUEUED)
        server.finish(job.extra[EXTRA_BATCH])
        results = {r.custom_id: r.vector for r in batch.results(job, key=KEY)}
        self.assertEqual(len(results), len(TEXTS))
        for n, text in enumerate(TEXTS):
            self.assertAlmostEqual(cosine(results[f"c-{n}"], hash_vector(text, DIMS)), 1.0, places=9)
        batch.cancel(job, key=KEY)
        self.assertEqual(urls, [
            ("POST", f"{base}/v1/files"), ("POST", f"{base}/v1/batches"), ("GET", f"{base}/v1/batches/batch-1"),
            ("GET", f"{base}/v1/batches/batch-1"), ("GET", f"{base}/v1/files/file-output-batch-1/content"),
            ("POST", f"{base}/v1/batches/batch-1/cancel"), ("GET", f"{base}/v1/batches/batch-1")])
        del urls[:]
        batch.discard(job, key=KEY)
        self.assertEqual(urls, [("GET", f"{base}/v1/batches/batch-1"), ("DELETE", f"{base}/v1/files/file-1"),
                                ("DELETE", f"{base}/v1/files/file-output-batch-1")])
        self.assertEqual(server.files, {})

    def test_a_voyage_job(self):
        self.run_job(FakeVoyageBatches(dims=DIMS, key=KEY), VoyageBatch, VoyageBatchTest.spec, voyage.BASE_URL)

    def test_an_openai_job(self):
        self.run_job(FakeOpenAIBatches(dims=DIMS, key=KEY), OpenAIBatch, OpenAIBatchTest.spec, openai.BASE_URL)


class ResultLineTest(unittest.TestCase):
    @staticmethod
    def line(**fields) -> bytes:
        return jsonl([{"custom_id": "c", "response": None, "error": None, **fields}])

    @staticmethod
    def ok(embedding, **body) -> dict:
        return {"status_code": 200, "body": {"data": [{"index": 0, "embedding": embedding}], **body}}

    def test_a_vector_comes_back_at_unit_length(self):
        result = result_of(line_of(self.line(response=self.ok([3, 4.0], usage={"total_tokens": 2}))))
        self.assertEqual((result.custom_id, result.vector, result.error, result.tokens), ("c", [0.6, 0.8], None, 2))

    def test_an_answer_without_a_vector_is_a_bad_response(self):
        two = {"status_code": 200, "body": {"data": [{"embedding": [1.0]}, {"embedding": [1.0]}]}}
        for response in (None, "ok", {}, {"status_code": "200"}, {"status_code": 200}, {"status_code": 200, "body": []},
                         {"status_code": 200, "body": {"data": []}}, {"status_code": 200, "body": {"data": {}}},
                         {"status_code": 200, "body": {"data": ["x"]}}, two, self.ok([]), self.ok("AAAA"), self.ok([0.0, 0]),
                         self.ok(["1"]), self.ok(None), self.ok([float("nan"), 1.0]), self.ok([1e154, 1e154]),
                         self.ok([10 ** 400])):
            with self.subTest(response=str(response)[:60]):
                result = result_of(line_of(self.line(response=response)))
                self.assertEqual((result.vector, result.error), (None, "bad_response"))

    def test_an_error_is_the_vendors_word_or_failed(self):
        for error, code in (({"code": "batch_expired"}, "batch_expired"), ({"code": "Bad Words"}, "failed"),
                            ({"code": "x" * 49}, "failed"), ({"code": 5}, "failed"), ({"message": "m"}, "failed"),
                            ("text", "failed")):
            with self.subTest(error=error):
                self.assertEqual(result_of(line_of(self.line(error=error))).error, code)

    def test_a_line_without_a_request_is_nothing(self):
        for raw in (b"", b"{", b"null", b'"c"', b"{}", b'{"custom_id": ""}', b'{"custom_id": null}'):
            with self.subTest(raw=raw):
                self.assertIsNone(line_of(raw))


if __name__ == "__main__":
    unittest.main()
