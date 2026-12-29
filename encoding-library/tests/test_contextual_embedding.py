"""The contract for a contextual model, on the reference vendor: a document's
chunks are embedded together, and one document never leaks into another."""
import unittest

from encoding_library.adapters.memory import HashBatch, HashVendor
from encoding_library.core.embed.protocol import GROUP_ID_CHARS, INPUT_QUERY, BatchInput
from encoding_library.core.registry import ModelSpec, spec_from_manifest

CONTEXTUAL = ModelSpec(id="hash/context", vendor="hash", name="context", dims=64, max_tokens=512, contextual=True)
PLAIN = ModelSpec(id="hash/plain", vendor="hash", name="plain", dims=64, max_tokens=512)
A = ["revenue grew this quarter", "it was the third rise in a row"]
B = ["the patient sleeps well"]


class ContextualEmbeddingTest(unittest.TestCase):
    def embed(self, texts, spec=CONTEXTUAL, **kw):
        return HashVendor().embed(texts, spec=spec, key=None, **kw).vectors

    def test_a_chunk_s_vector_depends_on_its_document(self):
        self.assertNotEqual(self.embed(A, groups=[2])[1], self.embed(A)[1])

    def test_documents_embedded_together_do_not_mix(self):
        self.assertEqual(self.embed(A + B, groups=[2, 1]), self.embed(A, groups=[2]) + self.embed(B, groups=[1]))
        self.assertNotEqual(self.embed(A + B, groups=[3])[2], self.embed(B, groups=[1])[0])

    def test_any_other_model_ignores_the_groups(self):
        self.assertEqual(self.embed(A, PLAIN, groups=[2]), self.embed(A, PLAIN))

    def test_a_query_is_a_document_of_its_own(self):
        self.assertEqual(self.embed(["revenue"], input_type=INPUT_QUERY), self.embed(["revenue"], groups=[1]))

    def test_groups_that_do_not_cover_the_texts_are_refused(self):
        for groups in ([1], [2, 1], [2, 0], []):
            with self.subTest(groups=groups), self.assertRaises(ValueError):
                self.embed(A, groups=groups)

    def test_a_batch_answers_by_document_with_the_sync_vectors(self):
        batch = HashBatch()
        inputs = [BatchInput("a0", A[0], "doc-a"), BatchInput("a1", A[1], "doc-a"), BatchInput("b0", B[0], "doc-b")]
        job = batch.submit(inputs, spec=CONTEXTUAL, key=None, job_id="job-1")
        batch.complete("job-1")
        found = {(r.custom_id, r.index): r.vector for r in batch.results(job, key=None)}
        expected = self.embed(A + B, groups=[2, 1])
        self.assertEqual(found, {("doc-a", 0): expected[0], ("doc-a", 1): expected[1], ("doc-b", 0): expected[2]})

    def test_a_batch_of_any_other_model_answers_by_input(self):
        batch = HashBatch()
        inputs = [BatchInput("a0", A[0], "doc-a"), BatchInput("a1", A[1], "doc-a")]
        job = batch.submit(inputs, spec=PLAIN, key=None, job_id="job-1")
        batch.complete("job-1")
        self.assertEqual([(r.custom_id, r.index) for r in batch.results(job, key=None)], [("a0", None), ("a1", None)])

    def test_the_registry_says_which_models_are_contextual(self):
        manifest = {"id": "local", "dims": 8, "maxTokens": 128}
        self.assertFalse(spec_from_manifest(manifest).contextual)
        self.assertTrue(spec_from_manifest({**manifest, "contextual": True}).contextual)
        self.assertLessEqual(GROUP_ID_CHARS, 40)


if __name__ == "__main__":
    unittest.main()
