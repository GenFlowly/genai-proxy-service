"""Work on an item that is cut short: by the end of the process, and by a
vendor that answers only some of the requests a long item takes."""
import json
import os
import tempfile
import threading
import unittest
from unittest import mock

from pipeline_case import HOUR, KIND, POLL, SMALL, Killed, PipelineCase, ScheduleCase, once, tokens_of

from encoding_library.adapters import voyage
from encoding_library.adapters.memory import hash_vector, hash_vectors
from encoding_library.adapters.openai import OpenAIVendor
from encoding_library.adapters.sqlite_db import Database
from encoding_library.adapters.sqlite_pending import SqliteJobs, SqlitePending
from encoding_library.adapters.voyage import VoyageVendor
from encoding_library.core import metrics
from encoding_library.core.config import MODE_BATCH, MODE_SYNC, ConfigError, RagConfig
from encoding_library.core.embed.protocol import EmbedderUnavailable, EmbeddingError
from encoding_library.core.net.transport import HttpResponse
from encoding_library.core.pipeline import batch
from encoding_library.core.pipeline.progress import STALE_SECONDS, Progress
from encoding_library.core.pipeline.stores import STATE_FAILED, STATE_PENDING, PendingItem
from encoding_library.core.registry import ModelSpec
from encoding_library.core.types import EmbedTarget

POISON = "poison pill"


class DyingProcessCases:
    """Some item ends the process that works on it: out of memory, or over the host's time."""

    def waiting(self, *texts, mode=MODE_SYNC):
        """Items saved while the vendor was away."""
        self.vendor.online = False
        for n, text in enumerate(texts):
            self.ingest(f"n{n}", text, mode=mode)
            self.clock.advance(1)
        self.vendor.online = True

    def passes(self, count, *, every=POLL):
        """How many of so many passes ended the process."""
        killed = 0
        for _ in range(count):
            try:
                self.embed_pending()
            except Killed:
                killed += 1
            self.clock.advance(every)
        return killed

    def deadly(self, text=POISON):
        real = self.vendor.embed

        def embed(texts, **kwargs):
            answer = real(texts, **kwargs)
            if text in texts:
                raise Killed()
            return answer

        self.vendor.embed = embed

    def parked(self, code):
        return self.sink.total(metrics.ITEMS_PARKED, code=code)

    def test_an_item_that_ends_the_process_is_tried_so_often_and_then_parked(self):
        self.deadly()
        self.waiting(POISON, "alpha", "beta")
        self.assertEqual(self.passes(3), 2)
        self.assertEqual(self.vector_count(), 2)
        self.assertEqual(self.passes(200, every=HOUR), self.rag.config.max_attempts - 2)
        self.assertEqual((self.queue(), self.parked("interrupted")), ({(MODE_SYNC, STATE_FAILED): 1}, 1))
        self.assertEqual(self.sink.total(metrics.ITEMS_PARKED), 1)

    def test_nor_does_one_whose_text_alone_is_too_much(self):
        real = self.rag.text.chunks

        def chunks(partition, kind, key):
            if key == "n0":
                raise Killed()
            return real(partition, kind, key)

        self.waiting(POISON, "alpha")
        self.rag.text.chunks = chunks
        self.assertEqual(self.passes(200, every=HOUR), self.rag.config.max_attempts)
        self.assertEqual((self.vector_count(), self.parked("interrupted")), (1, 1))

    def test_the_ones_beside_it_are_charged_once_and_embedded(self):
        self.deadly()
        self.waiting(*(f"word{n}" for n in range(20)), POISON, *(f"word{n}" for n in range(20, 40)))
        self.passes(3)
        self.assertEqual(self.vector_count(), 40)
        (row,) = self.every_row()
        self.assertEqual((row.key, row.attempts), ("n20", 2))

    def test_a_batch_row_past_its_cutoff_is_counted_the_same(self):
        self.vendor.batch = None
        self.deadly()
        self.ingest("n0", POISON)
        self.ingest("n1", "alpha")
        killed = 0
        for _ in range(300):
            self.clock.advance(HOUR)
            for call in (self.sweep, self.poll):
                try:
                    call()
                except Killed:
                    killed += 1
        self.assertEqual((killed, self.vector_count()), (self.rag.config.max_attempts, 1))
        self.assertEqual((sum(self.queue().values()), self.parked("interrupted")), (1, 1))

    def test_a_save_repeated_after_it_ended_the_process_does_not_begin_again(self):
        self.deadly()
        with self.assertRaises(Killed):
            self.ingest("n0", POISON, mode=MODE_SYNC)
        for _ in range(5):
            report = self.ingest("n0", POISON, mode=MODE_SYNC)
            self.assertEqual((report.queued, report.embedded), (True, False))
        self.assertEqual(len(self.vendor.calls), 1)
        self.assertEqual(self.passes(200, every=HOUR), self.rag.config.max_attempts - 1)
        self.assertEqual(self.parked("interrupted"), 1)
        # A later version is another item to find out about.
        self.assertTrue(self.ingest("n0", "alpha", 2, mode=MODE_SYNC).embedded)

    def test_a_row_another_worker_has_begun_is_left_to_it(self):
        self.waiting("alpha", "beta")
        inner = []
        once(self.vendor, "embed", lambda: inner.append(self.embed_pending()))
        outer = self.embed_pending()
        self.assertEqual((outer.items, inner[0].items, inner[0].dropped), (2, 0, 0))
        self.assertEqual(len(self.vendor.calls), 1)
        self.waiting("gamma", "delta")
        once(self.rag.pending, "due", lambda: inner.append(self.embed_pending()), before=False)
        outer = self.embed_pending()
        self.assertEqual((outer.items, outer.dropped, inner[1].items), (0, 2, 2))

    def test_a_try_that_ends_well_costs_the_queue_one_write_more(self):
        self.waiting("alpha", "beta")
        real, calls = self.rag.pending.put_back, []
        self.rag.pending.put_back = lambda row, **kwargs: calls.append(row.key) or real(row, **kwargs)
        self.assertEqual(self.embed_pending().items, 2)
        self.assertEqual(calls, ["n0", "n1"])

    # --- what is given back --------------------------------------------------
    def assert_untouched(self, count=3):
        rows = [row for row in self.every_row() if row.partition == "A"]
        self.assertEqual({(row.attempts, row.state) for row in rows}, {(0, STATE_PENDING)})
        self.assertEqual(len(rows), count)
        return rows

    def test_a_try_that_ends_for_another_reason_is_given_back(self):
        errors = [EmbeddingError(code) for code in ("rate_limited", "quota_exhausted", "key_rejected", "unavailable")]
        for error in (*errors, EmbedderUnavailable()):
            with self.subTest(error=str(error)):
                self.setUp()
                self.waiting("alpha", "beta", "gamma")
                for _ in range(20):
                    once(self.vendor, "embed", lambda: self.fail(error), before=False)
                    real, self.fail = self.fail, self.raising
                    try:
                        self.embed_pending()
                    finally:
                        self.fail = real
                    rows = self.assert_untouched()
                    self.assertEqual({row.retry_at for row in rows}, {0.0})
                    self.clock.advance(2 * HOUR)
                self.vendor.__dict__.pop("embed", None)
                self.assertEqual(self.embed_pending().items, 3)

    @staticmethod
    def raising(error):
        raise error

    def test_a_deadline_that_comes_in_between_gives_the_rows_back(self):
        self.waiting("alpha", "beta", "gamma")
        real, now = self.rag.text.chunks, [0.0]

        def slow(*args):
            now[0] += 10
            return real(*args)

        self.rag.text.chunks = slow
        with mock.patch.object(batch, "_timer", lambda: now[0]):
            report = self.embed_pending(deadline=self.clock() + 15)
        self.assertEqual((report.stopped, report.items, report.waiting), (True, 0, 3))
        self.assertEqual(self.vendor.calls, [])
        self.assert_untouched()

    def test_a_queue_that_fails_in_a_pass_leaves_the_others_uncounted(self):
        self.waiting("alpha", "beta", "gamma")
        once(self.vendor, "embed", lambda: self.raising(EmbeddingError("rate_limited", retriable=True)))
        once(self.rag.pending, "hold", lambda: self.raising(ConnectionError("down")))
        with self.assertRaises(ConnectionError):
            self.embed_pending()
        self.assert_untouched()

    def test_a_row_ahead_of_the_text_index_is_given_back(self):
        self.rag.pending.upsert(PendingItem("A", KIND, "n1", 3, MODE_SYNC, queued_at=self.clock()))
        self.ingest("n1", "alpha", 2, mode=MODE_BATCH)
        for _ in range(20):
            self.assertEqual(self.embed_pending().waiting, 1)
            self.assert_untouched(1)

    def test_an_answer_of_the_queue_that_is_lost_while_giving_back_does_not_end_the_pass(self):
        self.targets["B"] = EmbedTarget(SMALL.id, "key-b")
        self.waiting("alpha")
        self.vendor.online = False
        self.ingest("b", "beta", partition="B", mode=MODE_SYNC)
        self.vendor.online = True
        refused = self.vendor.embed

        def embed(texts, **kwargs):
            if "alpha" in texts:
                raise EmbeddingError("rate_limited", retriable=True)
            return refused(texts, **kwargs)

        self.vendor.embed = embed
        real, calls = self.rag.pending.put_back, []

        def put_back(row, **kwargs):
            calls.append(kwargs)
            if row.partition == "A" and kwargs["attempts"] == 0:
                raise ConnectionError("down")
            return real(row, **kwargs)

        self.rag.pending.put_back = put_back
        self.assertEqual(self.embed_pending().items, 1)
        self.assertEqual({row.key: row.attempts for row in self.every_row()}, {"n0": 1})
        self.assertEqual(self.sink.total(metrics.ADAPTER_ERRORS, operation="give_back", code="ConnectionError"), 1)

    def test_a_save_whose_vendor_or_store_is_away_costs_no_attempt(self):
        once(self.vendor, "embed", lambda: self.raising(EmbeddingError("rate_limited", retriable=True)))
        self.assertTrue(self.ingest("n1", "alpha", mode=MODE_SYNC).queued)
        self.vectors.fail_next = 1
        self.assertTrue(self.ingest("n2", "beta", mode=MODE_SYNC).queued)
        self.assertEqual({(row.key, row.attempts, row.retry_at) for row in self.every_row()}, {("n1", 0, 0.0), ("n2", 0, 0.0)})
        self.clock.advance(POLL)
        self.assertEqual(self.embed_pending().items, 2)


class MemoryDyingProcessTest(DyingProcessCases, PipelineCase):
    pass


class ContextualDyingProcessTest(DyingProcessCases, PipelineCase):
    contextual = True


class SqliteDyingProcessTest(DyingProcessCases, PipelineCase):
    def make_stores(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        db = Database(os.path.join(folder.name, "rag.db"))
        self.addCleanup(db.close)
        return SqlitePending(db, clock=self.clock), SqliteJobs(db)


class Bucket:
    """An embeddings endpoint that lets a key have so many tokens a minute, one
    a chunk's word, and takes a while over each request."""
    injects_key = False

    def __init__(self, clock, spec, *, tokens_a_minute, seconds=1.0):
        self.clock, self.spec = clock, spec
        self.rate = self.level = float(tokens_a_minute)
        self.seconds, self.at = seconds, clock()
        self.paid: dict[str, int] = {}
        self.tokens = self.requests = self.refused = 0

    def request(self, vendor, method, path, *, json=None, headers=None, files=None, data=None, timeout=60.0):
        now = self.clock()
        self.level, self.at = min(self.rate, self.level + (now - self.at) * self.rate / 60), now
        documents = json["inputs"] if self.spec.contextual else [[text] for text in json["input"]]
        tokens = sum(tokens_of(text) for document in documents for text in document)
        if tokens > self.level:
            self.refused += 1
            return HttpResponse(429, b"{}", {})
        self.level -= tokens
        self.clock.advance(self.seconds)
        self.requests += 1
        self.tokens += tokens
        rows = []
        for document in documents:
            for text in document:
                self.paid[text] = self.paid.get(text, 0) + 1
            vectors = hash_vectors(document, self.spec, [len(document)])
            rows.append([{"index": n, "embedding": vector} for n, vector in enumerate(vectors)])
        found = [{"index": n, "data": row} for n, row in enumerate(rows)] if self.spec.contextual else [
            {"index": n, "embedding": row[0]["embedding"]} for n, row in enumerate(rows)]
        return HttpResponse(200, _dump({"data": found, "usage": {"total_tokens": tokens}}), {})


def _dump(body) -> bytes:
    return json.dumps(body).encode("utf-8")


class LongItemTest(PipelineCase):
    """An item that takes more requests than its key may make in a while."""
    spec = ModelSpec(id="openai/large", vendor="openai", name="large", dims=16, max_tokens=8191)
    vendor_class = OpenAIVendor
    CHUNKS = 600

    def setUp(self):
        super().setUp()
        self.targets = {"A": EmbedTarget(self.spec.id, "k")}
        self.specs = [self.spec]
        self.start(tokens_a_minute=2000)

    def start(self, **bucket):
        self.bucket = Bucket(self.clock, self.spec, **bucket)
        self.sync = self.vendor_class(self.bucket, retries=0, backoff=0.0)
        self.rag = self.make_rag(vendors={self.spec.vendor: self.sync}, config=RagConfig(max_document_chars=10_000_000))

    def text(self, chunks, name="chunk"):
        return "\n\n".join(f"{name}{n} " + "word " * 9 for n in range(chunks))

    def wait(self, *items):
        """Queues items for the worker."""
        for key, text in items:
            self.rag.pending.upsert(PendingItem("A", KIND, key, 1, MODE_SYNC, queued_at=self.clock()))
            self.ingest(key, text, mode=MODE_BATCH)
            self.clock.advance(1)

    def worker(self, hours, *, anew=False, until=None):
        """A pass every ten minutes; `anew`: each in a process of its own. The hours it took."""
        for tick in range(int(hours * 6)):
            if anew:
                self.rag.progress = Progress(self.rag.config.progress_chunks)
            self.embed_pending()
            self.clock.advance(POLL)
            if until is not None and until():
                return tick / 6
        return hours

    def there(self, key):
        return lambda: key not in {row.key for row in self.every_row()}

    def assert_usage_is_what_was_paid(self):
        self.assertEqual(sum(tokens for _, _, tokens, _, _ in self.usage), self.bucket.tokens)
        self.assertEqual(sum(calls for _, _, _, calls, _ in self.usage), self.bucket.requests)

    def test_it_is_finished_by_a_process_that_stays_and_nothing_is_paid_twice(self):
        self.wait(("long", self.text(self.CHUNKS)), ("later", "a small note"))
        self.assertLess(self.worker(10, until=self.there("later")), 1)
        self.assertEqual(self.vectors.count("A", self.spec), 1)
        self.assertLess(self.worker(10, until=self.there("long")), 5)
        self.assertEqual(self.vectors.count("A", self.spec), self.CHUNKS + 1)
        self.assertEqual({count for text, count in self.bucket.paid.items()}, {1})
        self.assert_usage_is_what_was_paid()
        self.assertEqual((self.sink.total(metrics.ITEMS_PARKED), len(self.rag.progress)), (0, 0))

    def test_one_that_takes_more_tries_than_it_has_attempts_is_finished_too(self):
        """As long as each try gets further, and without a longer wait each time."""
        self.start(tokens_a_minute=1300)
        self.wait(("long", self.text(1500)), ("later", "a small note"))
        self.assertLess(self.worker(10, until=self.there("later")), 1)
        self.assertLess(self.worker(20, until=self.there("long")), 5)
        self.assertGreater(self.bucket.refused, self.rag.config.max_attempts)
        self.assertEqual({count for count in self.bucket.paid.values()}, {1})
        self.assertEqual((self.vectors.count("A", self.spec), self.queue()), (1501, {}))

    def test_its_vectors_are_those_of_one_call(self):
        self.assert_same_vectors()

    def assert_same_vectors(self):
        self.wait(("long", self.text(self.CHUNKS)))
        self.worker(20, until=self.there("long"))
        self.assertGreater(self.bucket.refused, 0)
        chunks = [chunk.text for chunk in self.rag.text.chunks("A", KIND, "long")]
        whole = Bucket(self.clock, self.spec, tokens_a_minute=1e9)
        expected = self.vendor_class(whole, retries=0).embed(chunks, spec=self.spec, key="k", groups=[len(chunks)]).vectors
        for n in range(self.CHUNKS):
            for got, wanted in zip(self.vectors.stored[("A", KIND, "long", n)], expected[n]):
                self.assertAlmostEqual(got, wanted, places=6)

    def test_processes_that_do_not_stay_begin_it_so_often_and_park_it(self):
        self.wait(("long", self.text(self.CHUNKS)), ("later", "a small note"))
        self.assertLess(self.worker(10, anew=True, until=self.there("later")), 1)
        self.worker(200, anew=True)
        self.assertEqual(self.queue(), {(MODE_SYNC, STATE_FAILED): 1})
        self.assertEqual(self.sink.total(metrics.ITEMS_PARKED, code="cut_short", kind=KIND), 1)
        self.assertLessEqual(max(self.bucket.paid.values()), self.rag.config.max_attempts)
        self.assertEqual(self.vectors.count("A", self.spec), 1)
        self.assert_usage_is_what_was_paid()

    def test_so_do_they_when_the_call_ends_with_an_error_nobody_knows(self):
        self.start(tokens_a_minute=1e9)
        real = self.bucket.request

        def breaking(vendor, method, path, **kwargs):
            if f"chunk{self.CHUNKS - 1} " in str(kwargs["json"]):
                raise ConnectionError("reset")
            return real(vendor, method, path, **kwargs)

        self.bucket.request = breaking
        self.wait(("long", self.text(self.CHUNKS)))
        self.worker(200, anew=True)
        self.assertEqual(self.sink.total(metrics.ITEMS_PARKED, code="cut_short"), 1)
        self.assertEqual(set(self.bucket.paid.values()), {self.rag.config.max_attempts})
        self.assert_usage_is_what_was_paid()

    def test_a_rate_limit_on_small_items_is_never_counted(self):
        self.start(tokens_a_minute=1)
        self.wait(("one", "a small note"), ("two", "another small note"))
        for _ in range(100):
            self.worker(1)
            self.assertEqual({row.attempts for row in self.every_row()}, {0})
        self.assertEqual((len(self.every_row()), self.usage), (2, []))

    def test_an_item_that_fits_a_request_is_not_charged_for_one_cut_in_it(self):
        """Its call is cut inside of it because others came before it."""
        self.start(tokens_a_minute=1300)
        self.wait(("first", self.text(100, "first")), ("second", self.text(100, "second")))
        self.sync._max_inputs = 200
        self.sync.limits = lambda spec, real=type(self.sync).limits: real(self.sync, spec)
        self.sync._requests = self.requests_of(120)
        report = self.embed_pending(limit=1000)
        self.assertEqual((report.items, report.failed), (1, 1))
        (row,) = self.every_row()
        self.assertEqual((row.key, row.attempts, row.retry_at), ("second", 0, 0.0))
        self.assert_usage_is_what_was_paid()

    def requests_of(self, size):
        """The vendor's own cut, at another number of chunks."""
        real = type(self.sync)._requests

        def requests(texts, spec, input_type, groups):
            whole = [call for start in range(0, len(texts), size)
                     for call in real(self.sync, texts[start:start + size], spec, input_type, None)]
            return whole

        return requests

    def test_nothing_of_it_is_found_before_it_is_whole(self):
        self.wait(("long", self.text(self.CHUNKS)))
        self.embed_pending()
        self.assertGreater(len(self.bucket.paid), 0)
        self.assertEqual((self.vectors.count("A", self.spec), self.vectors.written), (0, []))

    def customers(self, count, *, chunks, room, tokens_a_minute):
        """Each with a key and a rate of their own, and one item that takes several passes."""
        buckets = {}

        class ByKey:
            injects_key = False

            def request(_, *args, headers=None, **kwargs):
                key = headers["Authorization"]
                if key not in buckets:
                    buckets[key] = Bucket(self.clock, self.spec, tokens_a_minute=tokens_a_minute)
                return buckets[key].request(*args, headers=headers, **kwargs)

        self.sync = self.vendor_class(ByKey(), retries=0, backoff=0.0)
        self.rag = self.make_rag(vendors={self.spec.vendor: self.sync},
                                 config=RagConfig(max_document_chars=10_000_000, progress_chunks=room))
        self.targets = {f"C{n}": EmbedTarget(self.spec.id, f"key-{n}") for n in range(count)}
        for partition in self.targets:
            self.rag.pending.upsert(PendingItem(partition, KIND, "long", 1, MODE_SYNC, queued_at=self.clock()))
            self.ingest("long", self.text(chunks, partition), partition=partition, mode=MODE_BATCH)
        return buckets

    def test_long_items_of_several_customers_do_not_push_each_other_out(self):
        buckets = self.customers(5, chunks=600, room=700, tokens_a_minute=1500)
        self.assertLess(self.worker(48, until=lambda: not self.every_row()), 24)
        self.assertEqual({self.vectors.count(partition, self.spec) for partition in self.targets}, {600})
        self.assertEqual((self.sink.total(metrics.ITEMS_PARKED), len(self.rag.progress)), (0, 0))
        # One try each at most is bought in vain: the one that found no room.
        self.assertLessEqual(max(max(bucket.paid.values()) for bucket in buckets.values()), 2)

    def test_one_that_gets_no_further_gives_its_place_up(self):
        buckets = self.customers(2, chunks=600, room=700, tokens_a_minute=1500)
        self.embed_pending()
        (stuck,) = {item[0] for item in self.rag.progress._parts}
        buckets[f"Bearer {self.targets[stuck].key}"].rate = 0.0
        buckets[f"Bearer {self.targets[stuck].key}"].level = 0.0
        self.assertLess(self.worker(48, until=lambda: len(self.every_row()) == 1), 24)
        self.assertEqual({row.partition for row in self.every_row()}, {stuck})

    def test_a_later_version_begins_anew(self):
        self.wait(("long", self.text(self.CHUNKS)))
        self.embed_pending()
        self.assertGreater(len(self.rag.progress), 0)
        self.ingest("long", self.text(self.CHUNKS, "other"), 2, mode=MODE_SYNC)
        self.worker(10, until=self.there("long"))
        chunks = [chunk.text for chunk in self.rag.text.chunks("A", KIND, "long")]
        self.assertTrue(chunks[0].startswith("other0"))
        if not self.spec.contextual:
            for n in (0, 1, self.CHUNKS - 1):
                expected = hash_vector(chunks[n], self.spec.dims)
                for got, wanted in zip(self.vectors.stored[("A", KIND, "long", n)], expected):
                    self.assertAlmostEqual(got, wanted, places=6)

    def test_what_is_kept_goes_with_the_item(self):
        gone = {"item": lambda: self.rag.delete("A", KIND, "long"), "kind": lambda: self.rag.delete_vectors("A", KIND),
                "partition": lambda: self.rag.delete_partition("A", now=self.clock())}
        for name, delete in gone.items():
            with self.subTest(deleted=name):
                self.setUp()
                self.wait(("long", self.text(self.CHUNKS)))
                self.embed_pending()
                self.assertGreater(len(self.rag.progress), 0)
                delete()
                self.assertEqual(len(self.rag.progress), 0)
        self.setUp()
        self.wait(("long", self.text(self.CHUNKS)))
        self.embed_pending()
        self.rag.may_embed = lambda partition, kind: False
        self.clock.advance(HOUR)
        self.assertEqual(self.embed_pending().not_allowed, 1)
        self.assertEqual(len(self.rag.progress), 0)

    def test_a_save_that_is_cut_short_goes_on_in_the_worker(self):
        self.assertTrue(self.ingest("long", self.text(self.CHUNKS), mode=MODE_SYNC).queued)
        (row,) = self.every_row()
        self.assertEqual(row.attempts, 1)
        self.worker(10, until=self.there("long"))
        self.assertEqual({count for count in self.bucket.paid.values()}, {1})
        self.assert_usage_is_what_was_paid()

    def test_a_refusal_of_the_item_itself_after_some_answers_is_its_own(self):
        self.start(tokens_a_minute=1e9)
        real = self.bucket.request

        def refusing(vendor, method, path, **kwargs):
            if f"chunk{self.CHUNKS - 1} " in str(kwargs["json"]):
                return HttpResponse(400, b"{}", {})
            return real(vendor, method, path, **kwargs)

        self.bucket.request = refusing
        self.wait(("long", self.text(self.CHUNKS)), ("later", "a small note"))
        self.worker(200)
        self.assertEqual(self.sink.total(metrics.ITEMS_PARKED, code="bad_request"), 1)
        # Nobody tries it again: what was kept of it would hold its place for nothing.
        self.assertEqual(len(self.rag.progress), 0)
        self.assertEqual({count for text, count in self.bucket.paid.items()}, {1})
        self.assertEqual(self.vectors.count("A", self.spec), 1)
        self.assert_usage_is_what_was_paid()

    def test_an_answer_that_cannot_be_read_is_reported_all_the_same(self):
        self.start(tokens_a_minute=1e9)
        real = self.bucket.request

        def garbled(vendor, method, path, **kwargs):
            answer = json.loads(real(vendor, method, path, **kwargs).content)
            return HttpResponse(200, _dump({**answer, "data": answer["data"][:-1]}), {})

        self.bucket.request = garbled
        self.wait(("one", "a small note"))
        self.embed_pending()
        self.assertEqual({row.attempts for row in self.every_row()}, {1})
        self.assertEqual(self.bucket.requests, 1)
        self.assert_usage_is_what_was_paid()
        with self.assertRaises(EmbeddingError):
            self.rag.embed_query("A", self.targets["A"], "a question")
        self.assert_usage_is_what_was_paid()

    def test_the_first_part_is_kept_of_more_than_may_be(self):
        self.rag = self.make_rag(vendors={self.spec.vendor: self.sync}, config=RagConfig(progress_chunks=440))
        self.wait(("long", self.text(self.CHUNKS)))
        self.worker(10, until=self.there("long"))
        self.assertEqual(self.vectors.count("A", self.spec), self.CHUNKS)
        self.assertLessEqual(max(self.bucket.paid.values()), 2)
        chunks = [chunk.text for chunk in self.rag.text.chunks("A", KIND, "long")]
        self.assertEqual({self.bucket.paid[text] for text in chunks[:375]}, {1})

    def test_nothing_kept_is_begun_anew_and_counted(self):
        self.rag = self.make_rag(vendors={self.spec.vendor: self.sync}, config=RagConfig(progress_chunks=0))
        self.wait(("long", self.text(self.CHUNKS)))
        self.worker(200)
        self.assertEqual(self.sink.total(metrics.ITEMS_PARKED, code="cut_short"), 1)
        self.assertLessEqual(max(self.bucket.paid.values()), self.rag.config.max_attempts)


class LongContextualItemTest(LongItemTest):
    spec = ModelSpec(id="voyage/context", vendor="voyage", name="context", dims=16, max_tokens=8191, contextual=True)
    vendor_class = VoyageVendor

    def setUp(self):
        # As many chunks a request as the other vendor's, so that the item takes several.
        fewer = mock.patch.object(voyage, "CONTEXTUAL_MAX_CHUNKS_PER_CALL", 125)
        fewer.start()
        self.addCleanup(fewer.stop)
        super().setUp()

    def test_and_when_a_request_ends_inside_a_run_that_is_read_together(self):
        """Runs of 25 chunks over the limits of a request are cut in 10, 10 and 5."""
        with mock.patch.object(voyage, "CONTEXTUAL_MAX_CHUNKS_PER_CALL", 10):
            self.start(tokens_a_minute=1150)
            self.assert_same_vectors()

    def requests_of(self, size):
        real = type(self.sync)._requests

        def requests(texts, spec, input_type, groups):
            return [call for start in range(0, len(texts), size)
                    for call in real(self.sync, texts[start:start + size], spec, input_type, [len(texts[start:start + size])])]

        return requests


class OverdueLongItemTest(ScheduleCase):
    """The reviewer's case: a book no batch job takes, on a key with a rate limit."""

    def test_a_batch_kind_is_bounded_and_does_not_hold_the_others(self):
        spec = ModelSpec(id="openai/large", vendor="openai", name="large", dims=8, max_tokens=8191, batch_capable=True)
        self.targets = {"A": EmbedTarget(spec.id, "k")}
        self.specs = [spec]
        bucket = Bucket(self.clock, spec, tokens_a_minute=5000)
        self.rag = self.make_rag(vendors={"openai": OpenAIVendor(bucket, retries=0, backoff=0.0)})
        self.ingest("book", "\n\n".join(f"chunk{n} " + "word " * 9 for n in range(1500)))
        self.clock.advance(1)
        self.ingest("later", "a small note")
        done = {}
        for tick in range(48 * 6):
            if tick % 3 == 0:
                self.sweep()
            self.poll()
            self.embed_pending()
            self.clock.advance(POLL)
            for key in {"book", "later"} - {row.key for row in self.every_row()}:
                done.setdefault(key, tick / 6)
        self.assertLess(done["later"], 2)
        self.assertLess(done["book"], 12)
        self.assertEqual({count for count in bucket.paid.values()}, {1})
        self.assertEqual(sum(tokens for _, _, tokens, _, _ in self.usage), bucket.tokens)


class ProgressTest(unittest.TestCase):
    SPEC = ModelSpec("m", "v", "m", 2, 100)

    def item(self, key="k", version=1, partition="A"):
        return PendingItem(partition, KIND, key, version, MODE_SYNC)

    def keep(self, progress, chunks, key="k", *, of=None, now=0.0, **fields):
        texts = [f"{key} {n}" for n in range(of or chunks + 1)]
        return progress.keep(self.item(key, **fields), self.SPEC, texts, [[0.5 * n, 0.25] for n in range(chunks)], now)

    def take(self, progress, chunks, key="k", *, spec=SPEC, texts=None, of=None, **fields):
        return progress.take(self.item(key, **fields), spec, texts or [f"{key} {n}" for n in range(of or chunks + 1)])

    def test_what_is_kept_comes_back_exactly_until_it_is_forgotten(self):
        progress = Progress(10)
        self.assertTrue(self.keep(progress, 3))
        self.assertEqual(len(progress), 3)
        self.assertEqual(self.take(progress, 3), [[0.0, 0.25], [0.5, 0.25], [1.0, 0.25]])
        self.assertEqual((len(self.take(progress, 3)), len(progress)), (3, 3))
        progress.forget("A", KIND, "k")
        self.assertEqual((self.take(progress, 3), len(progress)), ([], 0))

    def test_nothing_comes_back_for_another_version_model_or_text(self):
        other = {"version": {"version": 2}, "partition": {"partition": "B"}, "key": {"key": "l"},
                 "model": {"spec": ModelSpec("n", "v", "n", 2, 100)}, "dims": {"spec": ModelSpec("m", "v", "m", 3, 100)},
                 "texts": {"texts": ["k 0", "k 1", "k two", "k 3"]}, "fewer texts": {"texts": ["k 0", "k 1", "k 2"]},
                 "a cut elsewhere": {"texts": ["k 0k", " 1", "k 2", "k 3"]}}
        for name, fields in other.items():
            with self.subTest(other=name):
                progress = Progress(10)
                self.keep(progress, 3)
                self.assertEqual(self.take(progress, 3, **{"key": "k", **fields}), [])

    def test_it_never_holds_more_than_it_may(self):
        progress = Progress(10)
        self.assertFalse(self.keep(Progress(0), 1))
        self.assertFalse(self.keep(progress, 11))
        self.assertTrue(self.keep(progress, 10))
        self.assertTrue(self.keep(progress, 10))
        self.assertEqual(len(progress), 10)

    def test_an_item_keeps_its_place_with_all_it_needs_until_it_is_done(self):
        progress = Progress(10)
        # Of 5 and 4 chunks, the last of which is missing.
        self.assertTrue(self.keep(progress, 1, "a", of=5) and self.keep(progress, 3, "b", of=4))
        self.assertFalse(self.keep(progress, 1, "c", of=2))
        self.assertTrue(self.keep(progress, 4, "a", of=5))
        self.assertEqual([len(self.take(progress, n, key, of=of)) for n, key, of in ((4, "a", 5), (3, "b", 4), (1, "c", 2))],
                         [4, 3, 0])
        self.assertTrue(progress.waits(self.item("c"), 2, 0.0))
        self.assertFalse(progress.waits(self.item("never tried"), 9, 0.0))
        progress.forget("A", KIND, "b")
        self.assertFalse(progress.waits(self.item("c"), 2, 0.0))
        self.assertTrue(self.keep(progress, 1, "c", of=2))

    def test_one_larger_than_all_the_room_has_it_alone(self):
        progress = Progress(10)
        self.assertTrue(self.keep(progress, 3, "a", of=50))
        self.assertFalse(self.keep(progress, 1, "b", of=2))
        progress.forget("A", KIND, "a")
        self.assertTrue(self.keep(progress, 1, "b", of=2))
        self.assertFalse(self.keep(progress, 3, "a", of=50))

    def test_one_that_gets_no_further_gives_way_to_who_needs_its_place(self):
        progress = Progress(10)
        self.keep(progress, 2, "a", of=5, now=0.0)
        self.keep(progress, 2, "b", of=5, now=1.0)
        # Tried again without getting any further.
        self.keep(progress, 2, "a", of=5, now=STALE_SECONDS)
        self.assertFalse(self.keep(progress, 1, "c", of=4, now=STALE_SECONDS))
        self.assertTrue(self.keep(progress, 1, "c", of=4, now=STALE_SECONDS + 0.5))
        self.assertEqual([len(self.take(progress, 2, key, of=5)) for key in "ab"], [0, 2])

    def test_one_that_gets_no_further_stays_while_there_is_room(self):
        progress = Progress(10)
        for n, key in enumerate("ab"):
            self.keep(progress, 2, key, of=3, now=float(n))
        late = STALE_SECONDS + 10.0
        self.assertTrue(self.keep(progress, 1, "c", of=4, now=late))
        self.assertEqual([len(self.take(progress, 2, key, of=3)) for key in "ab"], [2, 2])
        # Only as many give way as it takes, the one that has waited longest first.
        self.assertTrue(self.keep(progress, 1, "d", of=3, now=late))
        self.assertEqual([len(self.take(progress, 2, key, of=3)) for key in "ab"], [0, 2])

    def test_vectors_of_another_length_are_not_kept(self):
        self.assertFalse(Progress(10).keep(self.item(), self.SPEC, ["a", "b"], [[1.0, 2.0, 3.0]], 0.0))
        self.assertFalse(Progress(10).keep(self.item(), self.SPEC, ["a", "b"], [], 0.0))

    def test_it_forgets_an_item_a_kind_or_a_partition_and_no_other(self):
        progress = Progress(100)
        for partition in ("A", "AA"):
            for key in ("k", "l"):
                self.keep(progress, 1, key, partition=partition)
        progress.forget("A", KIND, "k")
        self.assertEqual(len(progress), 3)
        progress.forget("A", "other")
        self.assertEqual(len(progress), 3)
        progress.forget("A")
        self.assertEqual(len(progress), 2)
        progress.forget("AA", KIND)
        self.assertEqual(len(progress), 0)

    def test_it_is_shared_by_threads(self):
        progress, errors = Progress(50), []

        def work(name):
            try:
                for n in range(300):
                    self.keep(progress, 5, f"{name}{n % 7}")
                    self.take(progress, 5, f"{name}{(n + 3) % 7}")
                    progress.forget("A", KIND, f"{name}{n % 5}")
                    if len(progress) > 50:
                        raise AssertionError("over its size")
            except Exception as e:
                errors.append(e)

        threads = [threading.Thread(target=work, args=(name,)) for name in "abcd"]
        for thread in threads:
            thread.start()
        for thread in threads:
            thread.join()
        self.assertEqual(errors, [])

    def test_the_configuration(self):
        self.assertEqual(RagConfig.from_env({"RAG_PROGRESS_CHUNKS": "0"}).progress_chunks, 0)
        with self.assertRaises(ConfigError):
            RagConfig.from_env({"RAG_PROGRESS_CHUNKS": "-1"})


if __name__ == "__main__":
    unittest.main()
