"""The three batch embedders, each held to the same suite: the in-memory
reference, and Voyage's and OpenAI's Batch APIs over a fake of each vendor's
server."""
import unittest
from dataclasses import replace

from conformance.batch_embedder import KEY, NOW, BatchEmbedderConformance, ContextualBatchConformance
from conformance.fake_batch_vendor import FakeOpenAIBatches, FakeVoyageBatches

from encoding_library.adapters._hosted_batch import EXTRA_BATCH
from encoding_library.adapters.memory import HashBatch
from encoding_library.adapters.openai_batch import OpenAIBatch
from encoding_library.adapters.voyage_batch import VoyageBatch
from encoding_library.core.embed.calls import token_bound
from encoding_library.core.registry import ModelSpec

DIMS = 16


def clock() -> float:
    return NOW


class HashBatchTest(ContextualBatchConformance, BatchEmbedderConformance, unittest.TestCase):
    adapter = HashBatch
    spec = ModelSpec(id="hash/words", vendor="hash", name="words", dims=DIMS, max_tokens=512)
    contextual_spec = replace(spec, id="hash/context", name="context", contextual=True)
    vendor = "hash"

    def make(self):
        return HashBatch(clock=clock)

    def complete(self, embedder, job):
        embedder.complete(job.job_id)

    def fail_job(self, embedder, job):
        embedder.fail(job.job_id)

    def expire(self, embedder, job):
        embedder.expire(job.job_id)


class _HostedConformance(BatchEmbedderConformance):
    server_class: type
    stand_in = "a fake of the vendor's server"

    def setUp(self):
        self.server = self.server_class(dims=DIMS, key=KEY)

    def make(self):
        return self.adapter(self.server, clock=clock, backoff=0)

    def complete(self, embedder, job):
        self.server.run(job.extra[EXTRA_BATCH])
        self.server.finish(job.extra[EXTRA_BATCH])

    def fail_job(self, embedder, job):
        self.server.batches[job.extra[EXTRA_BATCH]]["status"] = "failed"

    def expire(self, embedder, job):
        self.server.finish(job.extra[EXTRA_BATCH], "expired", reached=2)

    def settle(self, embedder, job):
        self.server.settle(job.extra[EXTRA_BATCH])

    def held(self, embedder, job):
        batch = self.server.batches[job.extra[EXTRA_BATCH]]
        return bool({batch["input_file_id"], batch["output_file_id"], batch["error_file_id"]} & set(self.server.files))


class VoyageBatchTest(ContextualBatchConformance, _HostedConformance, unittest.TestCase):
    spec = ModelSpec(id="voyage/voyage-4-large", vendor="voyage", name="voyage-4-large", dims=DIMS, max_tokens=32_000)
    contextual_spec = replace(spec, id="voyage/voyage-context-4", name="voyage-context-4", contextual=True)
    vendor = "voyage"
    server_class = FakeVoyageBatches
    adapter = VoyageBatch

    def make(self):
        return VoyageBatch(self.server, clock=clock, backoff=0, tokens=token_bound)

    def windows(self, texts):
        """A context ends after every 25th chunk of the document, and before
        the 32,000 bytes of text, with 16 more for each chunk, run out."""
        sizes, used = [0], 0
        for n, text in enumerate(texts):
            cost = len(text.encode("utf-8")) + 16
            if sizes[-1] and (n % 25 == 0 or used + cost > 32_000):
                sizes.append(0)
                used = 0
            sizes[-1] += 1
            used += cost
        return sizes


class OpenAIBatchTest(_HostedConformance, unittest.TestCase):
    spec = ModelSpec(id="openai/text-embedding-3-small", vendor="openai", name="text-embedding-3-small", dims=DIMS,
                     max_tokens=8191)
    vendor = "openai"
    server_class = FakeOpenAIBatches
    adapter = OpenAIBatch


if __name__ == "__main__":
    unittest.main()
