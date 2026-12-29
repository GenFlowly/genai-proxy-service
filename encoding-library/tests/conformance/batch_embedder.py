"""What every core.embed.protocol.BatchEmbedder does, whatever is behind it.

A test class inherits BatchEmbedderConformance and unittest.TestCase, builds an
embedder in `make` and moves its jobs along in `complete`, `fail_job` and `expire`.
The vectors behind it are adapters.memory.hash_vector's, at any length."""
import math
from dataclasses import asdict, replace
from typing import Optional, Sequence

from conformance.named import OverAnAdapter
from encoding_library.adapters.memory import hash_vector, hash_vectors
from encoding_library.core.embed.batching import split_inputs
from encoding_library.core.embed.protocol import (
    EXTRA_ACCOUNT, GROUP_ID_CHARS, BatchInput, BatchJob, BatchLimits, BatchState,
)
from encoding_library.core.pipeline.ids import key_mark
from encoding_library.core.registry import ModelSpec

KEY = "vk-fake-1"
NOW = 1_790_000_000.0
TEXTS = ("alpha beta gamma", "delta epsilon", "caf\u00e9 \u4e2d\u6587 notes", "alpha beta", "zeta")


def cosine(a, b) -> float:
    return sum(x * y for x, y in zip(a, b)) / (math.sqrt(sum(x * x for x in a)) * math.sqrt(sum(y * y for y in b)))


def inputs_for(texts, prefix: str = "c", group: Optional[str] = None) -> list[BatchInput]:
    return [BatchInput(f"{prefix}-{n}", text, group) for n, text in enumerate(texts)]


class BatchEmbedderConformance(OverAnAdapter):
    spec: ModelSpec
    vendor: str

    def make(self):
        """An embedder whose clock reads NOW."""
        raise NotImplementedError

    def made(self):
        return self.make()

    def complete(self, embedder, job: BatchJob) -> None:
        raise NotImplementedError

    def fail_job(self, embedder, job: BatchJob) -> None:
        raise NotImplementedError

    def expire(self, embedder, job: BatchJob) -> None:
        raise NotImplementedError

    # --- helpers -------------------------------------------------------------
    def submit(self, embedder, inputs) -> BatchJob:
        self.jobs_sent = getattr(self, "jobs_sent", 0) + 1
        return embedder.submit(inputs, spec=self.spec, key=KEY, job_id=f"job-{self.jobs_sent}")

    def finished(self, embedder, inputs) -> BatchJob:
        job = self.submit(embedder, inputs)
        self.complete(embedder, job)
        return job

    def read(self, embedder, job: BatchJob) -> dict:
        results = list(embedder.results(job, key=KEY))
        by_id = {r.custom_id: r for r in results}
        self.assertEqual(len(by_id), len(results), "a custom id came back twice")
        return by_id

    def assert_vectors(self, results: dict, inputs) -> None:
        self.assertEqual(set(results), {i.custom_id for i in inputs})
        for item in inputs:
            result = results[item.custom_id]
            self.assertIsNone(result.error)
            self.assertEqual(len(result.vector), self.spec.dims)
            self.assertAlmostEqual(math.sqrt(sum(x * x for x in result.vector)), 1.0, places=9)
            self.assertAlmostEqual(cosine(result.vector, hash_vector(item.text, self.spec.dims)), 1.0, places=9)

    # --- limits --------------------------------------------------------------
    def test_the_limits_are_usable(self):
        limits = self.make().limits
        self.assertIsInstance(limits, BatchLimits)
        self.assertGreaterEqual(limits.max_inputs, 1)
        self.assertGreaterEqual(limits.max_bytes, 1)
        self.assertGreaterEqual(limits.completion_window_hours, 0)

    def test_inputs_split_by_the_limits_are_all_embedded(self):
        embedder = self.make()
        inputs = inputs_for([f"text number {n}" for n in range(embedder.limits.max_inputs + 5)])
        jobs = split_inputs(inputs, embedder.limits)
        self.assertGreater(len(jobs), 1)
        results: dict = {}
        for part in jobs:
            results.update(self.read(embedder, self.finished(embedder, part)))
        self.assert_vectors(results, inputs)

    # --- submit --------------------------------------------------------------
    def test_a_job_says_what_was_submitted(self):
        job = self.submit(self.make(), inputs_for(TEXTS))
        self.assertIsInstance(job, BatchJob)
        self.assertEqual((job.vendor, job.model, job.input_count, job.submitted_at),
                         (self.vendor, self.spec.id, len(TEXTS), NOW))
        self.assertEqual(job.job_id, "job-1")
        self.assertTrue(job.extra, "a job that was answered names what the vendor made of it")

    def test_a_job_holds_no_text_and_no_key(self):
        job = self.submit(self.make(), inputs_for(TEXTS))
        for value in job.extra.values():
            self.assertIsInstance(value, str)
        for secret in (KEY, *TEXTS):
            self.assertNotIn(secret, repr(job))

    def test_jobs_have_their_own_ids_and_results(self):
        embedder = self.make()
        first, second = inputs_for(TEXTS[:2], "a"), inputs_for(TEXTS[2:], "b")
        one, two = self.submit(embedder, first), self.submit(embedder, second)
        self.assertNotEqual(dict(one.extra), dict(two.extra))
        self.complete(embedder, one)
        self.complete(embedder, two)
        self.assert_vectors(self.read(embedder, two), second)
        self.assert_vectors(self.read(embedder, one), first)

    # --- status and results --------------------------------------------------
    def test_a_job_is_not_terminal_until_it_ends_and_then_completed(self):
        embedder = self.make()
        job = self.submit(embedder, inputs_for(TEXTS))
        self.assertFalse(embedder.status(job, key=KEY).terminal)
        self.complete(embedder, job)
        self.assertIs(embedder.status(job, key=KEY), BatchState.COMPLETED)

    def test_every_input_comes_back_as_a_unit_vector_of_its_text(self):
        embedder = self.make()
        inputs = inputs_for(TEXTS)
        self.assert_vectors(self.read(embedder, self.finished(embedder, inputs)), inputs)

    def test_a_job_read_back_from_a_store_is_the_same_job(self):
        embedder = self.make()
        inputs = inputs_for(TEXTS)
        job = self.finished(embedder, inputs)
        stored = BatchJob(**asdict(job))
        self.assertIs(embedder.status(stored, key=KEY), BatchState.COMPLETED)
        self.assert_vectors(self.read(embedder, stored), inputs)

    def test_custom_ids_come_back_untouched(self):
        embedder = self.make()
        ids = ["x" * 64, "a|b#c/d:0", "\u4e2d\u6587 id", 'quote"back\\slash', "0"]
        inputs = [BatchInput(custom_id, f"text {n}") for n, custom_id in enumerate(ids)]
        self.assert_vectors(self.read(embedder, self.finished(embedder, inputs)), inputs)

    def test_tokens_are_a_count_or_nothing(self):
        embedder = self.make()
        results = self.read(embedder, self.finished(embedder, inputs_for(TEXTS)))
        for count in [r.tokens for r in results.values()]:
            self.assertTrue(count is None or (type(count) is int and count >= 0), count)

    def test_a_text_with_line_breaks_is_one_input(self):
        embedder = self.make()
        inputs = inputs_for(["alpha\nbeta\r\ngamma\u2028delta\x85end", '{"custom_id": "c-0"}\n{"custom_id": "c-1"}'])
        self.assert_vectors(self.read(embedder, self.finished(embedder, inputs)), inputs)

    def test_a_group_changes_nothing_for_a_model_that_is_not_contextual(self):
        embedder = self.make()
        inputs = inputs_for(TEXTS[:3], "a", "doc-a") + inputs_for(TEXTS[3:], "b", "doc-b")
        results = self.read(embedder, self.finished(embedder, inputs))
        self.assert_vectors(results, inputs)
        self.assertEqual({r.index for r in results.values()}, {None})

    # --- discard -------------------------------------------------------------
    def held(self, embedder, job: BatchJob) -> bool:
        """Whether anything of the job's texts or vectors is still kept."""
        return bool(list(embedder.results(job, key=KEY)))

    def test_nothing_is_deleted_before_discard(self):
        # A reader that stopped halfway, or that could not store what it read to the end, starts over.
        embedder = self.make()
        inputs = inputs_for(TEXTS)
        job = self.finished(embedder, inputs)
        reader = iter(embedder.results(job, key=KEY))
        next(reader)
        reader.close()
        for _ in range(2):
            self.assert_vectors(self.read(embedder, job), inputs)
        self.assertTrue(self.held(embedder, job))

    def test_discard_leaves_nothing_and_can_be_repeated(self):
        embedder = self.make()
        job, other = self.finished(embedder, inputs_for(TEXTS, "a")), self.finished(embedder, inputs_for(TEXTS, "b"))
        for _ in range(2):
            self.assertIs(embedder.discard(job, key=KEY), True)
            self.assertFalse(self.held(embedder, job))
        self.assert_vectors(self.read(embedder, other), inputs_for(TEXTS, "b"))

    def test_a_cancelled_or_running_job_is_discarded_once_it_has_ended(self):
        embedder = self.make()
        for prefix, cancels in (("a", True), ("b", False)):
            with self.subTest(cancelled=cancels):
                job = self.submit(embedder, inputs_for(TEXTS, prefix))
                if cancels:
                    embedder.cancel(job, key=KEY)
                gone = embedder.discard(job, key=KEY)
                self.assertIs(gone, embedder.status(job, key=KEY).terminal)
                self.settle(embedder, job)
                self.assertIs(embedder.discard(job, key=KEY), True)
                self.assertFalse(self.held(embedder, job))
                self.assertIn(embedder.status(job, key=KEY), (BatchState.FAILED, BatchState.EXPIRED))

    def test_a_job_whose_submit_was_never_answered_is_found_by_its_id(self):
        embedder = self.make()
        ended, running, other = (self.submit(embedder, inputs_for(TEXTS, prefix)) for prefix in "abc")
        self.complete(embedder, ended)
        self.complete(embedder, other)
        for job in (ended, running):
            nameless = replace(job, extra={})
            embedder.discard(nameless, key=KEY)
            self.settle(embedder, job)
            self.assertIs(embedder.discard(nameless, key=KEY), True)
            self.assertFalse(self.held(embedder, job))
            self.assertTrue(embedder.status(job, key=KEY).terminal)
        self.assert_vectors(self.read(embedder, other), inputs_for(TEXTS, "c"))

    def test_a_job_that_never_reached_the_vendor_leaves_nothing_there(self):
        embedder = self.make()
        self.submit(embedder, inputs_for(TEXTS))
        never = BatchJob(self.vendor, "job-never", self.spec.id, NOW, 1, {EXTRA_ACCOUNT: key_mark("job-never", KEY)})
        self.assertIs(embedder.discard(never, key=KEY), True)

    # --- jobs that give no vectors -------------------------------------------
    def test_a_failed_job_is_failed(self):
        embedder = self.make()
        job = self.submit(embedder, inputs_for(TEXTS))
        self.fail_job(embedder, job)
        state = embedder.status(job, key=KEY)
        self.assertIs(state, BatchState.FAILED)
        self.assertTrue(state.terminal)

    def test_an_expired_job_is_expired(self):
        embedder = self.make()
        job = self.submit(embedder, inputs_for(TEXTS))
        self.expire(embedder, job)
        state = embedder.status(job, key=KEY)
        self.assertIs(state, BatchState.EXPIRED)
        self.assertTrue(state.terminal)

    def test_a_cancelled_job_never_completes(self):
        embedder = self.make()
        job = self.submit(embedder, inputs_for(TEXTS))
        embedder.cancel(job, key=KEY)
        self.settle(embedder, job)
        state = embedder.status(job, key=KEY)
        self.assertIn(state, (BatchState.FAILED, BatchState.EXPIRED))

    def test_cancelling_again_or_after_the_end_is_not_an_error(self):
        embedder = self.make()
        twice = self.submit(embedder, inputs_for(TEXTS, "a"))
        embedder.cancel(twice, key=KEY)
        embedder.cancel(twice, key=KEY)
        ended = self.finished(embedder, inputs_for(TEXTS, "b"))
        embedder.cancel(ended, key=KEY)

    def settle(self, embedder, job: BatchJob) -> None:
        """Lets a cancellation the vendor accepted take effect."""


class ContextualBatchConformance:
    """A contextual model's jobs, on top of what a BatchEmbedderConformance
    class makes (`make`, `complete`): each chunk's vector carries its
    document's context, and the answer is by document and place."""

    contextual_spec: ModelSpec
    A = ("revenue grew this quarter", "it was the third rise in a row", "the board approved")
    B = ("the patient sleeps well", "no change of dose")

    def windows(self, texts: Sequence[str]) -> list[int]:
        """The sizes of the contexts this embedder reads a document in."""
        return [len(texts)]

    def answered(self, inputs) -> dict:
        embedder = self.make()
        job = embedder.submit(inputs, spec=self.contextual_spec, key=KEY, job_id="job-1")
        self.complete(embedder, job)
        results = list(embedder.results(BatchJob(**asdict(job)), key=KEY))
        by_place = {(r.custom_id, r.index): r for r in results}
        self.assertEqual(len(by_place), len(results), "a chunk came back twice")
        return by_place

    def assert_document(self, results: dict, group: str, texts) -> None:
        expected = hash_vectors(texts, self.contextual_spec, self.windows(texts))
        self.assertEqual({index for name, index in results if name == group}, set(range(len(texts))))
        for index, vector in enumerate(expected):
            result = results[(group, index)]
            self.assertIsNone(result.error)
            self.assertAlmostEqual(math.sqrt(sum(x * x for x in result.vector)), 1.0, places=9)
            self.assertAlmostEqual(cosine(result.vector, vector), 1.0, places=9)

    def test_a_document_comes_back_by_group_and_place_in_its_own_context(self):
        results = self.answered(inputs_for(self.A, "a", "doc-a") + inputs_for(self.B, "b", "doc-b"))
        self.assertEqual(len(results), len(self.A) + len(self.B))
        self.assert_document(results, "doc-a", self.A)
        self.assert_document(results, "doc-b", self.B)

    def test_the_same_chunk_has_another_vector_in_another_document(self):
        shared = "the board approved"
        results = self.answered(inputs_for([shared, *self.A[:2]], "a", "doc-a") + inputs_for([shared, *self.B], "b", "doc-b"))
        self.assertLess(cosine(results[("doc-a", 0)].vector, results[("doc-b", 0)].vector), 0.999)

    def test_an_input_without_a_group_is_a_document_of_its_own(self):
        inputs = [BatchInput("lone~1~x", self.A[0]), *inputs_for(self.B, "b", "doc-b"), BatchInput("x" * 64, self.A[1])]
        results = self.answered(inputs)
        self.assert_document(results, "doc-b", self.B)
        for custom_id, text in (("lone~1~x", self.A[0]), ("x" * 64, self.A[1])):
            result = results[(custom_id, None)]
            expected, = hash_vectors([text], self.contextual_spec, [1])
            self.assertAlmostEqual(cosine(result.vector, expected), 1.0, places=9)

    def test_a_group_is_opaque(self):
        groups = ["g" * GROUP_ID_CHARS, "\u4e2d" * GROUP_ID_CHARS, "a~0~1~2", "~", "a|b#c/d:0", "line\nbreak"]
        inputs = [item for n, group in enumerate(groups) for item in inputs_for(self.A, f"{n}", group)]
        results = self.answered(inputs)
        for group in groups:
            self.assert_document(results, group, self.A)

    def test_a_long_document_keeps_every_chunk_in_its_place(self):
        texts = [f"part {n} " + f"word{n} " * (800 if n < 12 else 3) for n in range(60)]
        results = self.answered(inputs_for(self.B, "b", "doc-b") + inputs_for(texts, "a", "doc-a"))
        self.assertEqual(len(results), len(texts) + len(self.B))
        self.assert_document(results, "doc-a", texts)
        self.assert_document(results, "doc-b", self.B)

    def test_tokens_are_counts_or_nothing(self):
        for result in self.answered(inputs_for(self.A, "a", "doc-a")).values():
            self.assertTrue(result.tokens is None or (type(result.tokens) is int and result.tokens >= 0))
