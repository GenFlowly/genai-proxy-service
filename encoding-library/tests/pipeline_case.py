"""What the pipeline's tests share: the in-memory adapters, a fake clock and
a batch vendor that can be told to misbehave."""
import dataclasses
import itertools
import unittest
from unittest import mock

from encoding_library.adapters.memory import (
    HashBatch, HashVendor, MemoryJobs, MemoryPending, MemoryRecords, MemoryText, MemoryVectors, hash_vector,
)
from encoding_library.core import metrics
from encoding_library.core.config import MODE_BATCH, MODE_SYNC, RagConfig
from encoding_library.core.embed.protocol import BatchState, EmbeddingError
from encoding_library.core.pipeline import batch
from encoding_library.core.pipeline.ids import custom_id, group_id, made_from
from encoding_library.core.pipeline.stores import PHASE_ENDED
from encoding_library.core.rag import Rag, embed_everything
from encoding_library.core.registry import ChunkParams, ModelSpec, StaticRegistry
from encoding_library.core.search import terms as search_terms
from encoding_library.core.types import Chunk, Doc, EmbedTarget

SMALL = ModelSpec(id="hash/small", vendor="hash", name="small", dims=64, max_tokens=8000, chunk_size_tokens=300,
                  chunk_overlap_tokens=30, batch_capable=True)
LARGE = ModelSpec(id="hash/large", vendor="hash", name="large", dims=96, max_tokens=8000, batch_capable=True)
HOUR = 3600.0
# One poll to the next: the first wait of an item, and of a partition on hold.
POLL = HOUR / 6
# After the cutoff, and after the time a job of the in-memory vendor is given (its 12 h window and one).
LATE = 13.5 * HOUR
KIND = "memory"


class Killed(BaseException):
    """The process ends here: nothing after it runs, no handler included."""


class Clock:
    def __init__(self, at: float = 1_700_000_000.0):
        self.at = at

    def __call__(self) -> float:
        return self.at

    def advance(self, seconds: float) -> None:
        self.at += seconds


def tokens_of(*texts: str) -> int:
    return sum(len(search_terms.tokens(t)) for t in texts)


def chunk(partition: str, kind: str, key: str, version: int, n: int) -> tuple:
    """A chunk's fields, by which RecordingBatch knows it."""
    return partition, kind, key, version, n


class Names:
    """What the ids of a job stand for: the chunk's fields of each, whatever its text is by now."""

    def __init__(self):
        self.versions: dict[str, int] = {}
        self.chunks: dict[str, tuple] = {}

    def made_from(self, spec, chunks) -> str:
        mark = made_from(spec, chunks)
        self.versions[mark] = chunks[0].version
        return mark

    def custom_id(self, job_id, partition, kind, key, mark, n) -> str:
        token = custom_id(job_id, partition, kind, key, mark, n)
        self.chunks[token] = chunk(partition, kind, key, self.versions[mark], n)
        return token


def once(target, name: str, act, *, before: bool = True):
    """The next call of target.name runs act() before it, or after it with
    before=False; later calls are untouched."""
    real = getattr(target, name)

    def call(*args, **kwargs):
        setattr(target, name, real)
        if before:
            act()
            return real(*args, **kwargs)
        out = real(*args, **kwargs)
        act()
        return out

    setattr(target, name, call)


def once_a_job_becomes(phase: str, jobs, act):
    """The next change of a job to `phase` runs act() before it."""
    real = jobs.change

    def change(row, new):
        if new.phase == phase:
            jobs.change = real
            act()
        return real(row, new)

    jobs.change = change


def kill():
    raise Killed()


class RecordingBatch(HashBatch):
    """HashBatch that remembers what it was sent and can fail on request. The
    sets name chunks by their fields (see `chunk`), in whatever job they go
    out. A failed or expired job holds results for the chunks in `finished` only."""

    def __init__(self, *, limits=None, **kwargs):
        super().__init__(**kwargs)
        if limits is not None:
            self.limits = limits
        self.names = Names()
        self.inputs: dict[str, list] = {}
        self.sent_with: dict[str, tuple[str, str]] = {}
        self.refuse_keys: set = set()
        self.errors: set = set()
        self.missing: set = set()
        self.short: set = set()
        self.finished: set = set()
        self.extra: list = []
        self.keys_seen: set = set()
        self.status_calls = 0
        self.result_reads = 0

    def submit(self, inputs, *, spec, key, job_id):
        self.keys_seen.add(key)
        if key in self.refuse_keys:
            raise EmbeddingError("rate_limited", retriable=True)
        job = super().submit(inputs, spec=spec, key=key, job_id=job_id)
        self.inputs[job.job_id] = list(inputs)
        self.sent_with[job.job_id] = (spec.id, key)
        return job

    def status(self, job, *, key):
        self.keys_seen.add(key)
        self.status_calls += 1
        return super().status(job, key=key)

    def cancel(self, job, *, key):
        self.keys_seen.add(key)
        super().cancel(job, key=key)

    def discard(self, job, *, key):
        self.keys_seen.add(key)
        return super().discard(job, key=key)

    def _sent_as(self, job_id, result):
        if result.index is None:
            return result.custom_id
        return [i.custom_id for i in self.inputs[job_id] if i.group == result.custom_id][result.index]

    def results(self, job, *, key):
        self.result_reads += 1
        partial = super().status(job, key=key) != BatchState.COMPLETED
        for result in super().results(job, key=key):
            what = self.names.chunks[self._sent_as(job.job_id, result)]
            if what in self.missing or partial and what not in self.finished:
                continue
            if what in self.errors:
                yield dataclasses.replace(result, vector=None, error="failed")
            elif what in self.short:
                yield dataclasses.replace(result, vector=result.vector[:-1])
            else:
                yield result
        yield from self.extra


class RecordingVectors(MemoryVectors):
    def __init__(self):
        super().__init__()
        self.written: list[tuple[str, str, str, str, int]] = []
        self.stored: dict[tuple[str, str, str, int], list] = {}
        self.fail_next = 0

    def upsert(self, partition, kind, spec, rows):
        if self.fail_next:
            self.fail_next -= 1
            raise RuntimeError("vector store down")
        for row in rows:
            self.written.append((partition, kind, spec.id, row.key, row.version))
            self.stored[(partition, kind, row.key, row.n)] = list(row.vector)
        return super().upsert(partition, kind, spec, rows)


class PipelineCase(unittest.TestCase):
    batch_limits = None
    with_batch = True
    with_records = False
    contextual = False

    def setUp(self):
        self.clock = Clock()
        self.sink = metrics.MemorySink()
        metrics.set_sink(self.sink, strict=True)
        self.addCleanup(metrics.set_sink, metrics.NullSink())
        self.batch = RecordingBatch(limits=self.batch_limits, clock=self.clock) if self.with_batch else None
        self.vendor = HashVendor(batch=self.batch)
        self.vectors = RecordingVectors()
        self.records = MemoryRecords() if self.with_records else None
        self.usage: list[tuple] = []
        self.chunked_with: list[ChunkParams] = []
        self.targets: dict[str, EmbedTarget] = {"A": EmbedTarget(SMALL.id, "key-a")}
        self.specs = [dataclasses.replace(spec, contextual=self.contextual) for spec in (SMALL, LARGE)]
        self.rag = self.make_rag()
        numbers = itertools.count(1)
        names = self.batch.names if self.batch is not None else Names()
        for name, made in (("new_job_id", lambda: f"job-{next(numbers)}"), ("made_from", names.made_from),
                           ("custom_id", names.custom_id)):
            patch = mock.patch.object(batch, name, made)
            patch.start()
            self.addCleanup(patch.stop)

    def make_stores(self):
        return MemoryPending(self.clock), MemoryJobs()

    def make_rag(self, **overrides) -> Rag:
        def chunker(text, params):
            self.chunked_with.append(params)
            return [Chunk(n, part.strip()) for n, part in enumerate(p for p in text.split("\n\n") if p.strip())]

        def on_usage(partition, spec, tokens, calls, input_type):
            self.usage.append((partition, spec.id, tokens, calls, input_type))

        pending, jobs = self.make_stores()
        parts = dict(text=MemoryText(), vectors=self.vectors, records=self.records, vendors={"hash": self.vendor},
                     registry=StaticRegistry(self.specs), pending=pending, jobs=jobs, chunker=chunker, on_usage=on_usage,
                     may_embed=embed_everything)
        parts.update(overrides)
        rag = Rag(parts.pop("config", RagConfig()), **parts)
        rag.register_kind(KIND)
        rag.register_kind("message", mode=MODE_SYNC)
        return rag

    # --- helpers -------------------------------------------------------------
    def target_of(self, partition):
        return self.targets.get(partition)

    def ingest(self, key, text, version=1, *, partition="A", kind=KIND, mode=None, **fields):
        doc = Doc(partition, kind, key, text, version, **fields)
        if self.records is not None:
            self.records.put(doc)
        return self.rag.ingest(doc, target=self.targets.get(partition), targets=self.target_of, mode=mode, now=self.clock())

    def sent_as(self, key, *, job_id="job-1", partition="A", kind=KIND) -> tuple[str, list[str]]:
        """What a job calls an item whose text is the present one: its group's id, and its chunks'."""
        chunks = self.rag.text.chunks(partition, kind, key)
        name = (job_id, partition, kind, key, made_from(self.rag.spec(self.targets[partition].model_id), chunks))
        return group_id(*name), [custom_id(*name, chunk.ref.n) for chunk in chunks]

    def sweep(self):
        return self.rag.sweep(targets=self.target_of, now=self.clock())

    def poll(self):
        return self.rag.poll(targets=self.target_of, now=self.clock())

    def embed_pending(self, **kwargs):
        return self.rag.embed_pending(targets=self.target_of, now=self.clock(), **kwargs)

    def keyword(self, query, partition="A"):
        hits = self.rag.text.search([partition], search_terms.query_terms(query))
        return sorted({hit.chunk.ref.key for hit in hits})

    def semantic(self, query, partition="A", spec=SMALL):
        hits = self.rag.vectors.search(partition, spec, hash_vector(query, spec.dims))
        return sorted({hit.ref.key for hit in hits if hit.cosine > 0})

    def vector_count(self, partition="A", spec=SMALL):
        return self.rag.vectors.count(partition, spec)

    def queue(self):
        return self.rag.pending.counts()

    def rows(self):
        """Every queue row but the parked ones as (key, version, state)."""
        return [(row.key, row.version, row.state) for row in self.every_row()]

    def every_row(self):
        pending, late = self.rag.pending, self.clock() + 1e9
        rows = [row for partition in pending.partitions_overdue(late)
                for row in pending.overdue(late, partition, 100_000, now=late)]
        return sorted(rows, key=lambda row: (row.queued_at, row.item))

    def every_job(self):
        """Every job the job store has, whoever's and in whatever phase, oldest first."""
        jobs = self.rag.jobs
        return sorted((row for partition in jobs.partitions() for row in jobs.of_partition(partition)),
                      key=lambda row: (row.job.submitted_at, row.job.job_id))

    def job_ids(self):
        """The jobs somebody waits for."""
        return [row.job.job_id for row in self.every_job() if row.phase != PHASE_ENDED]

    def ended_ids(self):
        """The jobs whose vendor may still hold something of them."""
        return [row.job.job_id for row in self.every_job() if row.phase == PHASE_ENDED]

    def not_discarded(self):
        return self.sink.total(metrics.BATCH_JOBS, state="not_discarded")


class ScheduleCase(PipelineCase):
    """A sweep every half hour, a poll and the synchronous worker every ten
    minutes, and a vendor that takes `vendor_hours` over a batch."""
    vendor_hours = 1.0

    def setUp(self):
        super().setUp()
        self.started = self.clock()
        self.paid: list[tuple[float, str, tuple[str, ...]]] = []
        self.store_error = None
        self.unstorable: dict[str, Exception] = {}
        embed, submit, upsert = self.vendor.embed, self.batch.submit, self.vectors.upsert

        def paying_embed(texts, **kwargs):
            answer = embed(texts, **kwargs)
            self.paid.append((self.hours(), MODE_SYNC, tuple(texts)))
            return answer

        def paying_submit(inputs, **kwargs):
            job = submit(inputs, **kwargs)
            self.paid.append((self.hours(), MODE_BATCH, tuple(i.text for i in inputs)))
            return job

        def refusing_upsert(partition, kind, spec, rows):
            if self.store_error is not None:
                raise self.store_error
            for row in rows:
                if row.key in self.unstorable:
                    raise self.unstorable[row.key]
            return upsert(partition, kind, spec, rows)

        self.vendor.embed, self.batch.submit, self.vectors.upsert = paying_embed, paying_submit, refusing_upsert

    def hours(self) -> float:
        return round((self.clock() - self.started) / HOUR, 3)

    def run_for(self, hours, *, worker=True, each=None):
        for tick in range(int(round(hours * 6))):
            if each is not None:
                each(tick)
            self.finish_batches()
            if tick % 3 == 0:
                self.sweep()
            self.poll()
            if worker:
                self.embed_pending()
            self.clock.advance(POLL)

    def finish_batches(self):
        for job in self.batch.submitted:
            if (self.clock() - job.submitted_at >= self.vendor_hours * HOUR
                    and self.batch._jobs[job.job_id]["state"] == BatchState.QUEUED):
                self.batch.complete(job.job_id)

    def times_paid(self, text) -> int:
        return sum(text in texts for _, _, texts in self.paid)

    def attempts(self):
        return {row.key: row.attempts for row in self.every_row()}
