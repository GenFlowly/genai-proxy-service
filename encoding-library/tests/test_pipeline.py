"""The write pipeline's lifecycles, on the in-memory adapters and a fake
clock, for a plain model and for a contextual one."""
import dataclasses
import functools
import hashlib
import itertools
import logging
import unittest
from unittest import mock

from pipeline_case import (
    HOUR, KIND, LARGE, LATE, POLL, SMALL, PipelineCase, RecordingBatch, chunk, once, tokens_of,
)

from encoding_library.adapters.memory import hash_vector, hash_vectors
from encoding_library.core import metrics
from encoding_library.core.config import MODE_BATCH, MODE_SYNC, RagConfig
from encoding_library.core.embed.batching import line_bytes
from encoding_library.core.embed.protocol import (
    GROUP_ID_CHARS, BatchInput, BatchLimits, BatchResult, EmbedderUnavailable, EmbeddingError, EmbedResult, Limits,
)
from encoding_library.core.pipeline import batch as pipeline_batch
from encoding_library.core.pipeline import ingest as pipeline_ingest
from encoding_library.core.pipeline.batch import EmbedReport, SweepReport
from encoding_library.core.pipeline.ids import custom_id, group_id, job_name, new_job_id
from encoding_library.core.pipeline.ingest import IngestReport
from encoding_library.core.pipeline.stores import (
    PHASE_ENDED, PHASE_SUBMITTED, STATE_FAILED, STATE_PENDING, STATE_SUBMITTED, JobRow, PendingItem,
)
from encoding_library.core.rag import UnknownKind
from encoding_library.core.registry import ChunkParams
from encoding_library.core.types import Chunk, Doc, EmbedTarget


class CustomIdTest(unittest.TestCase):
    JOB = "0123456789abcdef"

    def test_it_is_deterministic_opaque_and_short(self):
        token = custom_id(self.JOB, "CU#1", "memory", "conv#1|msg:2", "7", 3)
        self.assertEqual(token, custom_id(self.JOB, "CU#1", "memory", "conv#1|msg:2", "7", 3))
        self.assertRegex(token, r"^[0-9a-f]{40}$")
        self.assertLessEqual(len(token), 64)
        for part in ("CU", "memory", "conv", "msg"):
            self.assertNotIn(part, token)

    def test_every_field_changes_it(self):
        base = custom_id(self.JOB, "p", "k", "key", "1", 0)
        others = [custom_id("another job", "p", "k", "key", "1", 0),
                  *(custom_id(self.JOB, *fields) for fields in (("q", "k", "key", "1", 0), ("p", "j", "key", "1", 0),
                                                                ("p", "k", "kez", "1", 0), ("p", "k", "key", "2", 0),
                                                                ("p", "k", "key", "1", 1)))]
        self.assertEqual(len({base, *others}), 7)

    def test_a_group_id_is_as_opaque_and_never_a_chunks_id(self):
        group = group_id(self.JOB, "CU#1", "memory", "conv#1|msg:2", "7")
        self.assertEqual(group, group_id(self.JOB, "CU#1", "memory", "conv#1|msg:2", "7"))
        self.assertRegex(group, r"^[0-9a-f]{%d}$" % GROUP_ID_CHARS)
        others = [group_id("another job", "CU#1", "memory", "conv#1|msg:2", "7"),
                  *(group_id(self.JOB, *fields) for fields in (("CU#2", "memory", "conv#1|msg:2", "7"),
                                                               ("CU#1", "memo", "conv#1|msg:2", "7"),
                                                               ("CU#1", "memory", "conv#1|msg:3", "7"),
                                                               ("CU#1", "memory", "conv#1|msg:2", "8")))]
        self.assertEqual(len({group, *others}), 6)
        keys = ["k", "k\x1f1", "k\x1fgroup", "k\x1f1\x1fgroup", ""]
        marks = ["0", "1", "group"]
        groups = {group_id(self.JOB, "p", "memory", key, mark) for key in keys for mark in marks}
        chunks = {custom_id(self.JOB, "p", "memory", key, mark, n) for key in keys for mark in marks for n in range(3)}
        self.assertEqual(groups & chunks, set())

    def test_fields_do_not_run_into_each_other(self):
        self.assertNotEqual(custom_id(self.JOB, "a", "b#c", "d", "1", 0), custom_id(self.JOB, "a#b", "c", "d", "1", 0))
        self.assertNotEqual(custom_id(self.JOB, "a", "b", "c", "11", 0), custom_id(self.JOB, "a", "b", "c", "1", 10))

    def test_nobody_without_the_jobs_own_id_can_check_a_guess(self):
        """The fields can be guessed. What a vendor holds of a job is all made with an id it never gets."""
        fields = ("customer-1", "memory", "n1", "1")
        known = {hashlib.sha256("\x1f".join(map(str, tried)).encode()).hexdigest()[:40]
                 for tried in ((*fields, 0), (*fields, "group"))}
        ids = {new_job_id() for _ in range(50)}
        self.assertEqual(len(ids), 50)
        for job_id in ids:
            self.assertGreaterEqual(len(bytes.fromhex(job_id)), 16)
            sent = {custom_id(job_id, *fields, 0), group_id(job_id, *fields)}
            name = job_name(job_id)
            self.assertNotIn(job_id, {*sent, name})
            self.assertFalse(sent & known)
            self.assertFalse(sent & {custom_id(name, *fields, 0), group_id(name, *fields)})
        self.assertEqual(len({job_name(job_id) for job_id in ids}), 50)


class BatchLifecycleTest(PipelineCase):
    def test_keywords_at_once_then_vectors_when_the_job_completes(self):
        report = self.ingest("n1", "the quick fox\n\njumps over lazy dogs", scope="s1", parent="p1", meta={"title": "T"})
        self.assertEqual(report, IngestReport(chunks=2, queued=True))
        self.assertEqual(self.keyword("fox"), ["n1"])
        self.assertEqual(self.vector_count(), 0)
        self.assertEqual(self.semantic("fox"), [])
        self.assertEqual(self.vendor.calls, [])

        swept = self.sweep()
        self.assertEqual((swept.due, swept.jobs, swept.submitted, swept.stored), (1, 1, 1, 0))
        self.assertEqual(self.queue(), {(MODE_BATCH, STATE_SUBMITTED): 1})
        self.assertEqual(self.job_ids(), ["job-1"])
        self.assertEqual(self.batch.sent_with["job-1"], (SMALL.id, "key-a"))

        before = self.poll()
        self.assertEqual((before.jobs, before.running, before.completed, before.stored), (1, 1, 0, 0))
        self.assertEqual(self.vector_count(), 0)
        self.assertEqual(self.queue(), {(MODE_BATCH, STATE_SUBMITTED): 1})
        self.assertEqual(self.job_ids(), ["job-1"])

        self.batch.complete("job-1")
        after = self.poll()
        self.assertEqual((after.completed, after.stored, after.released, after.dropped), (1, 1, 0, 0))
        self.assertEqual(self.vector_count(), 2)
        self.assertEqual(self.queue(), {})
        self.assertEqual(self.job_ids(), [])
        self.assertEqual(self.semantic("fox"), ["n1"])
        hit = self.rag.vectors.search(["A"], SMALL, hash_vector("fox", SMALL.dims))[0]
        self.assertEqual((hit.scope, hit.parent, dict(hit.meta)), ("s1", "p1", {"title": "T"}))
        self.assertEqual(self.vendor.calls, [])

    def test_the_vendor_sees_opaque_ids_and_never_ours(self):
        self.ingest("conversation#42|m:1", "alpha beta\n\ngamma delta")
        self.sweep()
        sent = self.batch.inputs["job-1"]
        self.assertEqual([i.custom_id for i in sent], self.sent_as("conversation#42|m:1")[1])
        self.assertEqual([i.text for i in sent], ["alpha beta", "gamma delta"])
        for item in sent:
            self.assertNotIn("conversation", item.custom_id)

    def test_a_sweep_with_nothing_due_submits_nothing(self):
        self.assertEqual(self.sweep().jobs, 0)
        self.assertEqual(self.poll().jobs, 0)
        self.assertEqual(self.batch.submitted, [])

    def test_a_second_sweep_does_not_resubmit_what_is_in_flight(self):
        self.ingest("n1", "alpha")
        self.sweep()
        again = self.sweep()
        self.assertEqual((again.due, again.jobs), (0, 0))
        self.assertEqual(len(self.batch.submitted), 1)

    def test_a_sweep_asks_the_vendor_for_nothing_but_the_job(self):
        def unasked(*args, **kwargs):
            raise AssertionError("asked")

        self.batch.status = self.batch.results = unasked
        self.ingest("n1", "alpha")
        self.assertEqual(self.sweep(), SweepReport(due=1, jobs=1, submitted=1))


class SyncModeTest(PipelineCase):
    def test_sync_embeds_at_once_and_queues_nothing(self):
        report = self.ingest("n1", "alpha beta\n\ngamma", mode=MODE_SYNC)
        self.assertEqual(report, IngestReport(chunks=2, embedded=True))
        self.assertEqual(self.queue(), {})
        self.assertEqual(self.vector_count(), 2)
        self.assertEqual(self.vendor.calls, [(2, "document")])
        self.assertEqual(self.semantic("gamma"), ["n1"])

    def test_the_mode_comes_from_the_kind_then_the_configuration(self):
        self.assertTrue(self.ingest("m1", "alpha", kind="message").embedded)
        self.assertTrue(self.ingest("n1", "alpha").queued)
        rag = self.make_rag(config=RagConfig(default_mode=MODE_SYNC))
        self.assertTrue(rag.ingest(Doc("A", KIND, "n2", "alpha", 1), target=self.targets["A"]).embedded)

    def test_an_unknown_mode_is_refused(self):
        with self.assertRaises(ValueError):
            self.ingest("n1", "alpha", mode="later")

    def test_offline_queues_a_sync_row_that_embed_pending_stores_once_online(self):
        self.vendor.online = False
        report = self.ingest("n1", "alpha beta", mode=MODE_SYNC)
        self.assertEqual(report, IngestReport(chunks=1, queued=True))
        self.assertEqual(self.queue(), {(MODE_SYNC, STATE_PENDING): 1})
        self.assertEqual(self.keyword("alpha"), ["n1"])
        self.assertEqual(self.vector_count(), 0)

        self.assertEqual(self.embed_pending(), EmbedReport(waiting=1))
        self.assertEqual(self.queue(), {(MODE_SYNC, STATE_PENDING): 1})

        self.vendor.online = True
        self.assertEqual(self.embed_pending(), EmbedReport(items=1, chunks=1))
        self.assertEqual(self.queue(), {})
        self.assertEqual(self.semantic("alpha"), ["n1"])

    def test_a_sweep_leaves_sync_rows_alone(self):
        self.vendor.online = False
        self.ingest("n1", "alpha", mode=MODE_SYNC)
        self.vendor.online = True
        self.assertEqual(self.sweep().due, 0)
        self.assertEqual(self.queue(), {(MODE_SYNC, STATE_PENDING): 1})

    def test_a_rejected_key_or_any_vendor_failure_queues_instead_of_raising(self):
        for error in (EmbeddingError("key_rejected"), EmbeddingError("rate_limited", retriable=True),
                      RuntimeError("socket closed")):
            with self.subTest(error=type(error).__name__):
                def fail(texts, *, spec, key, input_type="document", groups=None, error=error):
                    raise error

                self.vendor.embed = fail
                report = self.ingest(f"n-{type(error).__name__}-{getattr(error, 'code', '')}", "alpha", mode=MODE_SYNC)
                self.assertEqual((report.chunks, report.embedded, report.queued), (1, False, True))
        self.assertEqual(self.queue(), {(MODE_SYNC, STATE_PENDING): 3})

    def test_a_vendor_adapter_that_is_missing_queues_too(self):
        rag = self.make_rag(vendors={})
        report = rag.ingest(Doc("A", KIND, "n1", "alpha", 1), target=self.targets["A"], mode=MODE_SYNC)
        self.assertEqual((report.embedded, report.queued), (False, True))

    def test_a_vector_store_failure_leaves_the_item_queued_and_the_save_has_succeeded(self):
        self.vectors.fail_next = 1
        self.assertEqual(self.ingest("n1", "alpha", mode=MODE_SYNC), IngestReport(chunks=1, queued=True))
        self.assertEqual(self.keyword("alpha"), ["n1"])
        self.assertEqual(self.queue(), {(MODE_SYNC, STATE_PENDING): 1})
        self.clock.advance(POLL)
        self.assertEqual(self.embed_pending().items, 1)
        self.assertEqual(self.vector_count(), 1)

    def test_a_store_that_will_not_take_the_item_does_not_fail_the_save(self):
        def refuse(partition, kind, spec, rows):
            raise ValueError("a key over the limit")

        self.vectors.upsert = refuse
        self.assertEqual(self.ingest("n1", "alpha", mode=MODE_SYNC), IngestReport(chunks=1, queued=True))
        ((attempts, retry_at),) = [(row.attempts, row.retry_at) for row in self.every_row()]
        self.assertEqual((attempts, retry_at), (1, self.clock() + POLL))
        self.assertEqual(self.keyword("alpha"), ["n1"])

    def test_a_failure_that_is_not_the_items_uses_no_attempt_of_a_save(self):
        self.vendor.embed = lambda *args, **kwargs: (_ for _ in ()).throw(EmbeddingError("key_rejected"))
        self.assertTrue(self.ingest("n1", "alpha", mode=MODE_SYNC).queued)
        self.assertEqual([(row.attempts, row.retry_at) for row in self.every_row()], [(0, 0.0)])

    def test_the_save_of_a_parked_item_starts_it_afresh(self):
        self.rag = self.make_rag(config=RagConfig(max_attempts=1))
        self.vectors.fail_next = 0
        real, self.vectors.upsert = self.vectors.upsert, lambda *args: (_ for _ in ()).throw(ValueError("no"))
        self.ingest("n1", "alpha", mode=MODE_SYNC)
        self.assertEqual(self.queue(), {(MODE_SYNC, STATE_FAILED): 1})
        self.clock.advance(100 * HOUR)
        self.assertEqual((self.embed_pending(), self.poll().overdue), (EmbedReport(), EmbedReport()))
        self.vectors.upsert = real
        self.assertTrue(self.ingest("n1", "alpha").queued)
        self.assertEqual(self.queue(), {(MODE_BATCH, STATE_PENDING): 1})

    def test_a_text_index_failure_raises_and_queues_nothing(self):
        def broken(doc, chunks):
            raise RuntimeError("text index down")

        self.rag.text.put = broken
        with self.assertRaises(RuntimeError):
            self.ingest("n1", "alpha")
        self.assertEqual(self.queue(), {})

    def test_a_sync_save_closes_the_row_an_earlier_failure_left(self):
        self.vendor.online = False
        self.ingest("n1", "alpha", mode=MODE_SYNC)
        self.vendor.online = True
        self.assertTrue(self.ingest("n1", "alpha", mode=MODE_SYNC).embedded)
        self.assertEqual(self.queue(), {})


class IngestTest(PipelineCase):
    def test_an_unregistered_kind_is_refused(self):
        with self.assertRaises(UnknownKind):
            self.ingest("x", "alpha", kind="unheard")
        with self.assertRaises(UnknownKind):
            self.rag.delete("A", "unheard", "x")
        self.assertEqual(self.rag.text.count("A"), 0)

    def test_chunking_follows_the_target_model_and_the_default_without_one(self):
        self.ingest("n1", "alpha")
        self.rag.ingest(Doc("A", KIND, "n2", "alpha", 1), target=EmbedTarget(SMALL.id))
        self.rag.ingest(Doc("A", KIND, "n3", "alpha", 1))
        self.assertEqual(self.chunked_with, [SMALL.chunk_params, SMALL.chunk_params, ChunkParams()])

    def test_without_a_target_the_item_is_keyword_only_and_nothing_is_queued(self):
        report = self.rag.ingest(Doc("A", KIND, "n1", "alpha beta", 1))
        self.assertEqual(report, IngestReport(chunks=1))
        self.assertEqual(self.keyword("alpha"), ["n1"])
        self.assertEqual(self.queue(), {})

    def test_without_a_vector_index_or_a_pending_store_nothing_is_queued_or_embedded(self):
        for missing in ({"vectors": None}, {"pending": None}):
            with self.subTest(missing=list(missing)):
                rag = self.make_rag(**missing)
                report = rag.ingest(Doc("A", KIND, "n1", "alpha", 1), target=self.targets["A"], mode=MODE_SYNC)
                self.assertEqual(report, IngestReport(chunks=1))
                self.assertEqual(rag.embed_pending(targets=self.target_of), EmbedReport())
                self.assertEqual(rag.sweep(targets=self.target_of).jobs, 0)
                self.assertEqual(rag.poll(targets=self.target_of).jobs, 0)
        self.assertEqual(self.vendor.calls, [])

    def test_batch_jobs_need_a_job_store(self):
        rag = self.make_rag(jobs=None)
        with self.assertRaises(ValueError):
            rag.sweep(targets=self.target_of)
        with self.assertRaises(ValueError):
            rag.poll(targets=self.target_of)

    def test_empty_text_removes_the_item(self):
        self.ingest("n1", "alpha", mode=MODE_SYNC)
        self.ingest("n2", "alpha")
        for key in ("n1", "n2"):
            report = self.ingest(key, "  \n ", 2)
            self.assertEqual(report, IngestReport(deleted=True))
        self.assertEqual(self.rag.text.count("A"), 0)
        self.assertEqual(self.vector_count(), 0)
        self.assertEqual(self.queue(), {})

    def test_an_empty_older_version_removes_nothing(self):
        self.ingest("n1", "alpha", 5)
        self.assertEqual(self.ingest("n1", "", 4), IngestReport(superseded=True))
        self.assertEqual(self.keyword("alpha"), ["n1"])
        self.assertEqual(self.queue(), {(MODE_BATCH, STATE_PENDING): 1})

    def test_an_older_version_changes_nothing_and_queues_nothing(self):
        self.ingest("n1", "newer words", 2, mode=MODE_SYNC)
        for mode in (MODE_BATCH, MODE_SYNC):
            report = self.ingest("n1", "older words", 1, mode=mode)
            self.assertEqual(report, IngestReport(superseded=True))
        self.assertEqual(self.keyword("older"), [])
        self.assertEqual(self.queue(), {})
        self.assertEqual({w[4] for w in self.vectors.written}, {2})


class SupersessionTest(PipelineCase):
    def test_results_of_a_job_for_an_earlier_version_are_dropped(self):
        self.ingest("n1", "first wording", 1)
        self.sweep()
        self.ingest("n1", "second wording entirely", 2)
        self.assertEqual(self.queue(), {(MODE_BATCH, STATE_PENDING): 1})

        self.batch.complete("job-1")
        polled = self.poll()
        self.assertEqual((polled.completed, polled.stored), (1, 0))
        self.assertEqual(self.vector_count(), 0)
        self.assertEqual(self.queue(), {(MODE_BATCH, STATE_PENDING): 1})
        self.assertEqual(self.job_ids(), [])

        swept = self.sweep()
        self.assertEqual((swept.jobs, swept.submitted), (1, 1))
        self.assertEqual([i.text for i in self.batch.inputs["job-2"]], ["second wording entirely"])
        self.batch.complete("job-2")
        self.assertEqual(self.poll().stored, 1)
        self.assertEqual(self.semantic("entirely"), ["n1"])
        self.assertEqual(self.semantic("first"), [])
        self.assertEqual({w[4] for w in self.vectors.written}, {2})
        self.assertEqual(self.queue(), {})

    def test_a_later_version_whose_save_was_cut_short_takes_the_row_over(self):
        self.ingest("n1", "first", 1)
        self.rag.text.put(Doc("A", KIND, "n1", "second", 2), [Chunk(0, "second")])
        swept = self.sweep()
        self.assertEqual((swept.due, swept.dropped, swept.jobs), (1, 1, 0))
        self.assertEqual(self.rows(), [("n1", 2, STATE_PENDING)])
        self.assertEqual(self.sweep().submitted, 1)
        self.batch.complete("job-2")
        self.assertEqual(self.poll().stored, 1)
        self.assertEqual({w[4] for w in self.vectors.written}, {2})
        self.assertEqual(self.semantic("second"), ["n1"])

    def test_a_row_ahead_of_the_text_index_waits(self):
        self.ingest("n1", "first", 1)
        self.rag.pending.upsert(PendingItem("A", KIND, "n1", 3, MODE_BATCH))
        swept = self.sweep()
        self.assertEqual((swept.waiting, swept.jobs), (1, 0))
        self.assertEqual(self.queue(), {(MODE_BATCH, STATE_PENDING): 1})

    def test_a_sync_save_of_a_later_version_wins_over_a_job_in_flight(self):
        self.ingest("n1", "first wording", 1)
        self.sweep()
        self.assertTrue(self.ingest("n1", "second wording", 2, mode=MODE_SYNC).embedded)
        self.batch.complete("job-1")
        polled = self.poll()
        self.assertEqual((polled.completed, polled.stored, polled.released), (1, 0, 0))
        self.assertEqual({w[4] for w in self.vectors.written}, {2})
        self.assertEqual(self.semantic("second"), ["n1"])
        self.assertEqual(self.queue(), {})

    def test_vectors_made_while_a_later_version_was_saved_are_not_stored(self):
        working = self.vendor.embed

        def embed(texts, *, spec, key, input_type="document", groups=None):
            self.rag.text.put(Doc("A", KIND, "n1", "second", 2), [Chunk(0, "second")])
            return working(texts, spec=spec, key=key, input_type=input_type, groups=groups)

        self.vendor.embed = embed
        report = self.ingest("n1", "first", 1, mode=MODE_SYNC)
        self.assertEqual((report.embedded, report.superseded), (False, True))
        self.assertEqual(self.vectors.written, [])
        self.assertEqual(self.rows(), [("n1", 2, STATE_PENDING)])

    def test_embed_pending_goes_on_with_the_later_version(self):
        self.vendor.online = False
        self.ingest("n1", "first", 1, mode=MODE_SYNC)
        self.vendor.online = True
        self.rag.text.put(Doc("A", KIND, "n1", "second", 2), [Chunk(0, "second")])
        self.assertEqual(self.embed_pending(), EmbedReport(dropped=1))
        self.assertEqual(self.vectors.written, [])
        self.assertEqual(self.embed_pending(), EmbedReport(items=1, chunks=1))
        self.assertEqual({w[4] for w in self.vectors.written}, {2})
        self.assertEqual(self.queue(), {})

    def test_a_write_that_came_over_a_later_versions_vectors_is_made_good(self):
        self.ingest("n1", "first wording", 1)
        self.sweep()
        self.batch.complete("job-1")
        once(self.vectors, "upsert", lambda: self.ingest("n1", "second wording", 2, mode=MODE_SYNC))
        polled = self.poll()
        self.assertEqual((polled.stored, polled.dropped), (0, 1))
        self.assertEqual([w[4] for w in self.vectors.written], [2, 1])
        self.assertEqual(self.rows(), [("n1", 2, STATE_PENDING)])
        self.assertEqual(self.embed_pending(mode=MODE_BATCH).items, 1)
        self.assertEqual(self.vectors.written[-1][4], 2)
        self.assertEqual(self.queue(), {})


class DeletedMidFlightTest(PipelineCase):
    with_records = True

    def test_results_for_a_deleted_item_are_dropped(self):
        self.ingest("n1", "alpha beta")
        self.ingest("n2", "gamma delta")
        self.sweep()
        report = self.rag.delete("A", KIND, "n1")
        self.assertEqual((report.text, report.pending), (1, 1))
        self.batch.complete("job-1")
        polled = self.poll()
        self.assertEqual((polled.completed, polled.stored), (1, 1))
        self.assertEqual(sorted({w[3] for w in self.vectors.written}), ["n2"])
        self.assertEqual(self.keyword("alpha"), [])
        self.assertEqual(self.queue(), {})
        self.assertEqual(self.job_ids(), [])

    def test_an_item_gone_from_the_record_store_is_dropped_and_cleaned(self):
        self.ingest("n1", "alpha beta")
        self.ingest("n2", "gamma delta", mode=MODE_SYNC)
        self.sweep()
        self.records.remove("A", KIND, "n1")
        self.batch.complete("job-1")
        polled = self.poll()
        self.assertEqual((polled.completed, polled.stored, polled.dropped), (1, 0, 1))
        self.assertEqual(self.rag.text.chunks("A", KIND, "n1"), [])
        self.assertEqual(sorted({w[3] for w in self.vectors.written}), ["n2"])
        self.assertEqual(self.keyword("gamma"), ["n2"])
        self.assertEqual(self.queue(), {})

    def test_a_delete_that_runs_while_the_vectors_are_written_leaves_none(self):
        self.ingest("n1", "alpha beta")
        self.sweep()
        self.batch.complete("job-1")
        once(self.vectors, "upsert", lambda: self.rag.delete("A", KIND, "n1"))
        polled = self.poll()
        self.assertEqual((polled.stored, polled.dropped), (0, 1))
        self.assertEqual(len(self.vectors.written), 1)
        self.assertEqual(self.vector_count(), 0)
        self.assertEqual((self.queue(), self.job_ids()), ({}, []))

    def test_embed_pending_cleans_an_item_gone_from_the_record_store(self):
        self.ingest("n0", "old vectors", mode=MODE_SYNC)
        self.vendor.online = False
        self.ingest("n0", "new words", 2, mode=MODE_SYNC)
        self.vendor.online = True
        self.records.remove("A", KIND, "n0")
        self.assertEqual(self.embed_pending(), EmbedReport(dropped=1))
        self.assertEqual(self.rag.text.count("A"), 0)
        self.assertEqual(self.vector_count(), 0)
        self.assertEqual(self.queue(), {})

    def test_an_item_gone_from_the_record_store_is_not_stored_by_the_fallback(self):
        self.vendor.batch = None
        self.ingest("n1", "alpha beta")
        self.records.remove("A", KIND, "n1")
        swept = self.sweep()
        self.assertEqual((swept.stored, swept.dropped), (0, 1))
        self.assertEqual(self.vector_count(), 0)
        self.assertEqual(self.rag.text.count("A"), 0)

    def test_delete_removes_text_vectors_and_the_row(self):
        self.ingest("n1", "alpha beta\n\ngamma", mode=MODE_SYNC)
        self.ingest("n1", "alpha beta\n\ngamma\n\ndelta", 2)
        report = self.rag.delete("A", KIND, "n1")
        self.assertEqual((report.text, report.vectors, report.pending, report.jobs), (3, 2, 1, 0))
        self.assertEqual(self.rag.delete("A", KIND, "n1"), pipeline_ingest.DeleteReport())


class FailedJobTest(PipelineCase):
    def test_a_failed_or_expired_job_gives_its_items_back_to_the_next_sweep(self):
        for end in ("fail", "expire"):
            with self.subTest(end=end):
                key = f"n-{end}"
                self.ingest(key, f"words of {end}")
                self.sweep()
                job_id = self.job_ids()[0]
                getattr(self.batch, end)(job_id)
                polled = self.poll()
                self.assertEqual((polled.failed, polled.released, polled.stored), (1, 1, 0))
                self.assertEqual(self.queue(), {(MODE_BATCH, STATE_PENDING): 1})
                self.assertEqual(self.job_ids(), [])

                swept = self.sweep()
                self.assertEqual((swept.jobs, swept.submitted), (1, 1))
                retry = self.job_ids()[0]
                self.assertNotEqual(retry, job_id)
                self.batch.complete(retry)
                self.assertEqual(self.poll().stored, 1)
                self.assertEqual(self.semantic(end), [key])
                self.assertEqual(self.queue(), {})

    def test_a_submit_failure_leaves_that_group_pending_and_the_others_go_out(self):
        self.targets["B"] = EmbedTarget(SMALL.id, "key-b")
        self.batch.refuse_keys = {"key-a"}
        self.ingest("a1", "alpha")
        self.ingest("b1", "beta", partition="B")
        swept = self.sweep()
        self.assertEqual((swept.jobs, swept.submitted, swept.failed), (1, 1, 1))
        self.assertEqual(self.queue(), {(MODE_BATCH, STATE_PENDING): 1, (MODE_BATCH, STATE_SUBMITTED): 1})
        self.assertEqual([row.partition for row in self.every_job()], ["B"])
        self.batch.refuse_keys = set()
        self.assertEqual(self.sweep().submitted, 1)

    def test_an_unknown_model_holds_its_partition_only(self):
        self.targets["A"] = EmbedTarget("hash/unheard", "key-a")
        self.targets["B"] = EmbedTarget(SMALL.id, "key-b")
        self.rag.pending.upsert(PendingItem("A", KIND, "a1", 1, MODE_BATCH))
        self.ingest("b1", "beta", partition="B")
        swept = self.sweep()
        self.assertEqual((swept.waiting, swept.failed, swept.submitted), (1, 0, 1))
        self.assertEqual((self.rag.pending.held("A").code, self.rag.pending.held("B")), ("unknown_model", None))

    def test_a_store_failure_keeps_the_job_and_the_next_poll_stores_without_embedding_again(self):
        self.ingest("n1", "alpha")
        self.ingest("n2", "beta")
        self.sweep()
        self.batch.complete("job-1")
        self.vectors.fail_next = 3  # the two together, then each alone
        first = self.poll()
        self.assertEqual((first.retry, first.completed, first.stored, first.errors), (1, 0, 0, 2))
        self.assertEqual(self.job_ids(), ["job-1"])
        self.assertEqual(self.queue(), {(MODE_BATCH, STATE_SUBMITTED): 2})
        self.clock.advance(POLL)
        second = self.poll()
        self.assertEqual((second.completed, second.stored), (1, 2))
        self.assertEqual(self.queue(), {})
        self.assertEqual(len(self.batch.submitted), 1)
        self.assertEqual(self.vendor.calls, [])
        self.assertEqual(len(self.usage), 1)

    def test_a_job_whose_status_cannot_be_read_is_left_for_the_next_poll(self):
        self.ingest("n1", "alpha")
        self.sweep()

        def broken(job, *, key):
            raise EmbeddingError("unavailable", retriable=True)

        working = self.batch.status
        self.batch.status = broken
        polled = self.poll()
        self.assertEqual((polled.errors, polled.completed), (1, 0))
        self.assertEqual(self.job_ids(), ["job-1"])
        self.assertIsNone(self.rag.pending.held("A"))
        self.batch.status = working
        self.batch.complete("job-1")
        self.assertEqual(self.poll().stored, 1)

    def test_a_job_made_for_a_model_the_partition_left_is_dropped_and_resubmitted(self):
        self.ingest("n1", "alpha")
        self.sweep()
        self.targets["A"] = EmbedTarget(LARGE.id, "key-a")
        self.batch.complete("job-1")
        polled = self.poll()
        self.assertEqual((polled.failed, polled.released, polled.stored), (1, 1, 0))
        self.assertEqual((self.batch.cancelled, self.batch.discarded), (["job-1"], ["job-1"]))
        self.assertEqual(self.sink.total(metrics.ITEMS_RELEASED, code="model_changed"), 1)
        self.assertEqual(self.vector_count(spec=SMALL), 0)
        self.sweep()
        self.assertEqual(self.batch.sent_with["job-2"], (LARGE.id, "key-a"))
        self.batch.complete("job-2")
        self.poll()
        self.assertEqual((self.vector_count(spec=SMALL), self.vector_count(spec=LARGE)), (0, 1))


class CutoffTest(PipelineCase):
    def test_a_job_running_past_the_cutoff_is_cancelled_and_its_items_embedded_now(self):
        self.ingest("n1", "alpha beta\n\ngamma")
        self.sweep()
        self.clock.advance(11 * HOUR)
        early = self.poll()
        self.assertEqual((early.running, early.abandoned, early.overdue), (1, 0, EmbedReport()))

        self.clock.advance(1.9 * HOUR)
        self.assertEqual((self.poll().running, self.batch.cancelled), (1, []))
        self.clock.advance(0.2 * HOUR)
        late = self.poll()
        self.assertEqual((late.abandoned, late.released), (1, 1))
        self.assertEqual(late.overdue, EmbedReport(items=1, chunks=2))
        self.assertEqual(self.batch.cancelled, ["job-1"])
        self.assertEqual(self.vendor.calls, [(2, "document")])
        self.assertEqual(self.vector_count(), 2)
        self.assertEqual(self.queue(), {})
        self.assertEqual(self.job_ids(), [])

        self.batch.complete("job-1")
        reads = self.batch.result_reads
        after = self.poll()
        self.assertEqual((after.jobs, after.stored), (0, 0))
        self.assertEqual(self.batch.result_reads, reads)
        self.assertEqual(len(self.vectors.written), 2)

    def test_the_cutoff_is_configuration(self):
        self.batch.limits = dataclasses.replace(self.batch.limits, completion_window_hours=1.0)
        self.rag = self.make_rag(config=RagConfig(batch_cutoff_hours=3.0))
        self.ingest("n1", "alpha")
        self.sweep()
        self.ingest("n2", "beta")
        self.clock.advance(2.9 * HOUR)
        self.assertEqual((self.poll().abandoned, self.vector_count()), (0, 0))
        self.clock.advance(0.2 * HOUR)
        self.assertEqual((self.poll().abandoned, self.vector_count()), (1, 2))

    def test_rows_submitted_late_keep_their_job_while_it_is_young(self):
        self.ingest("n1", "alpha")
        self.targets.pop("A")
        self.clock.advance(11.5 * HOUR)
        self.assertEqual(self.sweep().passed_over, 1)
        self.targets["A"] = EmbedTarget(SMALL.id, "key-a")
        self.sweep()
        self.clock.advance(1.5 * HOUR)
        polled = self.poll()
        self.assertEqual((polled.running, polled.abandoned, polled.overdue), (1, 0, EmbedReport()))
        self.assertEqual(self.batch.cancelled, [])
        self.batch.complete("job-1")
        self.assertEqual(self.poll().stored, 1)
        self.assertEqual(self.vendor.calls, [])

    def test_an_overdue_row_of_any_mode_is_embedded_by_the_poll(self):
        self.vendor.online = False
        self.ingest("s1", "alpha", mode=MODE_SYNC)
        self.batch.refuse_keys = {"key-a"}
        self.ingest("b1", "beta")
        self.sweep()
        self.clock.advance(LATE)
        self.assertEqual(self.poll().overdue, EmbedReport(waiting=2))
        self.vendor.online = True
        self.assertEqual(self.poll().overdue, EmbedReport(items=2, chunks=2))
        self.assertEqual(self.queue(), {})

    def test_an_overdue_partition_without_a_target_waits_and_its_job_is_ended(self):
        self.ingest("n1", "alpha")
        self.sweep()
        self.targets.pop("A")
        self.clock.advance(LATE)
        polled = self.poll()
        self.assertEqual((polled.waiting, polled.abandoned, polled.overdue), (1, 1, EmbedReport(passed_over=1)))
        self.assertEqual((self.batch.discarded, self.ended_ids(), polled.undiscarded), ([], ["job-1"], 1))
        self.assertEqual(self.job_ids(), [])
        self.assertEqual(self.queue(), {(MODE_BATCH, STATE_PENDING): 1})

    def test_a_submitted_row_with_no_job_behind_it_is_released_and_embedded(self):
        self.ingest("n1", "alpha")
        self.sweep()
        self.rag.jobs.finish("job-1", "A")
        self.clock.advance(LATE)
        polled = self.poll()
        self.assertEqual((polled.released, polled.overdue.items), (1, 1))
        self.assertEqual(self.queue(), {})

    def test_the_overdue_pass_keeps_to_the_chunk_budget(self):
        self.rag = self.make_rag(config=RagConfig(embed_pass_chunks=2))
        self.batch.refuse_keys = {"key-a"}
        for n in range(3):
            self.ingest(f"n{n}", f"word{n}")
            self.clock.advance(1)
        self.clock.advance(LATE)
        self.assertEqual(self.poll().overdue.items, 2)
        self.assertEqual(self.poll().overdue.items, 1)


class NoTargetTest(PipelineCase):
    def test_a_partition_without_a_target_stays_pending_until_one_appears(self):
        self.ingest("n1", "alpha beta")
        target = self.targets.pop("A")
        for _ in range(3):
            swept = self.sweep()
            self.assertEqual((swept.due, swept.passed_over, swept.jobs), (0, 1, 0))
            self.assertEqual(self.poll().jobs, 0)
        self.assertEqual(self.embed_pending(mode=MODE_BATCH), EmbedReport(passed_over=1))
        self.assertEqual(self.keyword("alpha"), ["n1"])
        self.assertEqual(self.queue(), {(MODE_BATCH, STATE_PENDING): 1})
        self.assertEqual(self.batch.submitted, [])

        self.targets["A"] = target
        self.assertEqual(self.sweep().submitted, 1)
        self.batch.complete("job-1")
        self.assertEqual(self.poll().stored, 1)
        self.assertEqual(self.semantic("alpha"), ["n1"])

    def test_a_job_whose_partition_lost_its_target_is_left_in_flight(self):
        self.ingest("n1", "alpha")
        self.sweep()
        target = self.targets.pop("A")
        self.batch.complete("job-1")
        polled = self.poll()
        self.assertEqual((polled.waiting, polled.completed), (1, 0))
        self.assertEqual(self.job_ids(), ["job-1"])
        self.targets["A"] = target
        self.assertEqual(self.poll().stored, 1)

    def test_a_resolver_that_fails_for_one_partition_does_not_stop_the_others(self):
        self.targets["B"] = EmbedTarget(SMALL.id, "key-b")
        self.ingest("a1", "alpha")
        self.ingest("b1", "beta", partition="B")

        def resolve(partition):
            if partition == "A":
                raise RuntimeError("settings unavailable")
            return self.targets[partition]

        swept = self.rag.sweep(targets=resolve, now=self.clock())
        self.assertEqual((swept.passed_over, swept.submitted), (1, 1))


class NoBatchEndpointTest(PipelineCase):
    with_batch = False

    def test_batch_rows_are_embedded_by_the_sweep_itself(self):
        self.ingest("n1", "alpha beta\n\ngamma")
        self.ingest("n2", "delta")
        swept = self.sweep()
        self.assertEqual((swept.due, swept.jobs, swept.submitted, swept.stored), (2, 0, 0, 2))
        self.assertEqual(self.vendor.calls, [(3, "document")])
        self.assertEqual(self.vector_count(), 3)
        self.assertEqual((self.queue(), self.every_job()), ({}, []))
        self.assertEqual(self.semantic("gamma"), ["n1"])
        self.assertEqual(self.poll().jobs, 0)

    def test_a_vendor_that_is_away_leaves_the_items_pending(self):
        self.vendor.online = False
        self.ingest("n1", "alpha")
        swept = self.sweep()
        self.assertEqual((swept.waiting, swept.failed, swept.jobs), (1, 0, 0))
        self.assertEqual(self.queue(), {(MODE_BATCH, STATE_PENDING): 1})
        self.vendor.online = True
        self.assertEqual(self.sweep().stored, 1)

    def test_a_store_that_is_away_leaves_the_item_pending(self):
        self.ingest("n1", "alpha")
        self.vectors.fail_next = 1
        swept = self.sweep()
        self.assertEqual((swept.stored, swept.failed), (0, 1))
        self.assertEqual(self.queue(), {(MODE_BATCH, STATE_PENDING): 1})
        self.assertEqual((self.sweep().stored, len(self.vendor.calls)), (0, 1))
        self.clock.advance(2 * POLL)
        self.assertEqual(self.sweep().stored, 1)

    def test_a_job_of_a_vendor_that_has_no_endpoint_here_any_more_gives_its_rows_back(self):
        self.vendor.batch = RecordingBatch(clock=self.clock)
        self.ingest("n1", "alpha")
        self.sweep()
        self.assertEqual(self.job_ids(), ["job-1"])
        self.vendor.batch = None
        polled = self.poll()
        self.assertEqual((polled.failed, polled.released, polled.undiscarded), (1, 1, 1))
        self.assertEqual(self.queue(), {(MODE_BATCH, STATE_PENDING): 1})
        self.assertEqual(self.job_ids(), [])
        self.assertEqual(self.sweep().stored, 1)


class LimitsTest(PipelineCase):
    batch_limits = BatchLimits(max_inputs=3, max_bytes=1_000_000, completion_window_hours=12.0)

    def chunk_keys(self, job_id):
        known = {name: key for key in self.sizes for name in self.sent_as(key, job_id=job_id)[1]}
        return [known[i.custom_id] for i in self.batch.inputs[job_id]]

    def test_more_inputs_than_a_job_holds_become_several_jobs_with_whole_items(self):
        self.sizes = {"n1": 2, "n2": 1, "n3": 2, "n4": 1, "n5": 2}
        for key, size in self.sizes.items():
            self.ingest(key, "\n\n".join(f"{key} part{n}" for n in range(size)))
            self.clock.advance(1)
        swept = self.sweep()
        self.assertEqual((swept.jobs, swept.submitted), (3, 5))
        jobs = [self.chunk_keys(job.job_id) for job in self.batch.submitted]
        self.assertEqual(jobs, [["n1", "n1", "n2"], ["n3", "n3", "n4"], ["n5", "n5"]])
        for job in self.batch.submitted:
            self.assertLessEqual(job.input_count, 3)
            self.batch.complete(job.job_id)
        self.assertEqual(self.poll().stored, 5)
        self.assertEqual(self.vector_count(), 8)
        self.assertEqual(self.queue(), {})

    def test_an_item_is_never_cut_to_fill_a_job(self):
        self.sizes = {"n1": 2, "n2": 2}
        for key, size in self.sizes.items():
            self.ingest(key, "\n\n".join(f"{key} part{n}" for n in range(size)))
            self.clock.advance(1)
        self.sweep()
        self.assertEqual([self.chunk_keys(job.job_id) for job in self.batch.submitted], [["n1", "n1"], ["n2", "n2"]])

    def test_jobs_are_split_by_bytes_too(self):
        per_input = line_bytes(BatchInput("c" * 40, "x" * 100, "g" * GROUP_ID_CHARS))
        self.batch.limits = BatchLimits(max_inputs=100, max_bytes=2 * per_input, completion_window_hours=12.0)
        self.sizes = {"n1": 1, "n2": 1, "n3": 1}
        for key in self.sizes:
            self.ingest(key, "x" * 100)
            self.clock.advance(1)
        self.sweep()
        self.assertEqual([job.input_count for job in self.batch.submitted], [2, 1])

    def test_an_item_no_job_can_hold_goes_through_the_synchronous_fallback(self):
        self.ingest("big", "\n\n".join(f"part{n}" for n in range(4)))
        self.clock.advance(1)
        self.ingest("n1", "small")
        swept = self.sweep()
        self.assertEqual((swept.jobs, swept.submitted, swept.oversize, swept.stored), (1, 1, 1, 1))
        self.assertEqual(self.vendor.calls, [(4, "document")])
        self.assertEqual([job.input_count for job in self.batch.submitted], [1])
        self.assertEqual(self.vector_count(), 4)
        self.assertEqual(self.queue(), {(MODE_BATCH, STATE_SUBMITTED): 1})

    def test_an_item_no_job_can_hold_stays_queued_while_its_vendor_is_away(self):
        self.ingest("big", "\n\n".join(f"part{n}" for n in range(4)))
        self.vendor.online = False
        swept = self.sweep()
        self.assertEqual((swept.oversize, swept.waiting, swept.failed), (0, 1, 0))
        self.vendor.online = True
        self.assertEqual(self.sweep().oversize, 1)
        self.assertEqual(self.queue(), {})


class PartitionsTest(PipelineCase):
    def setUp(self):
        super().setUp()
        self.targets["B"] = EmbedTarget(LARGE.id, "key-b")

    def test_two_partitions_on_two_models_get_their_own_jobs_and_collections(self):
        self.ingest("a1", "apple orchard")
        self.ingest("shared", "apple of partition a")
        self.ingest("b1", "banana grove", partition="B")
        self.ingest("shared", "banana of partition b", partition="B")
        swept = self.sweep()
        self.assertEqual((swept.jobs, swept.submitted), (2, 4))
        self.assertEqual(sorted(self.batch.sent_with.values()), [(LARGE.id, "key-b"), (SMALL.id, "key-a")])
        self.assertEqual(sorted(row.partition for row in self.every_job()), ["A", "B"])
        for job in self.batch.submitted:
            self.batch.complete(job.job_id)
        self.assertEqual(self.poll().stored, 4)

        self.assertEqual((self.vector_count("A", SMALL), self.vector_count("A", LARGE)), (2, 0))
        self.assertEqual((self.vector_count("B", LARGE), self.vector_count("B", SMALL)), (2, 0))
        self.assertEqual(sorted({(w[0], w[2]) for w in self.vectors.written}), [("A", SMALL.id), ("B", LARGE.id)])
        self.assertEqual(self.semantic("apple", "A", SMALL), ["a1", "shared"])
        self.assertEqual(self.semantic("banana", "B", LARGE), ["b1", "shared"])

    def test_one_partitions_items_never_appear_under_the_other(self):
        self.ingest("a1", "apple orchard")
        self.ingest("b1", "banana grove", partition="B")
        self.sweep()
        for job in self.batch.submitted:
            self.batch.complete(job.job_id)
        self.poll()
        self.assertEqual(self.semantic("apple", "B", LARGE), [])
        self.assertEqual(self.semantic("apple", "B", SMALL), [])
        self.assertEqual(self.semantic("banana", "A", SMALL), [])
        self.assertEqual(self.keyword("apple", "B"), [])
        self.assertEqual({w[0] for w in self.vectors.written if w[3] == "a1"}, {"A"})
        for job_id, inputs in self.batch.inputs.items():
            partition = "A" if self.batch.sent_with[job_id][1] == "key-a" else "B"
            key = "a1" if partition == "A" else "b1"
            self.assertEqual([i.custom_id for i in inputs], self.sent_as(key, job_id=job_id, partition=partition)[1])

    def test_a_result_naming_another_partitions_chunk_is_not_stored(self):
        self.ingest("a1", "apple orchard")
        self.ingest("b1", "banana grove", partition="B")
        self.sweep()
        job_a = next(j for j, sent in self.batch.sent_with.items() if sent[1] == "key-a")
        self.batch.extra = [BatchResult(name, hash_vector("stolen", SMALL.dims), None, 1) for job_id in self.batch.inputs
                            for name in self.sent_as("b1", job_id=job_id, partition="B")[1]]
        self.batch.complete(job_a)
        polled = self.poll()
        self.assertEqual(polled.stored, 1)
        self.assertEqual({w[0] for w in self.vectors.written}, {"A"})
        self.assertEqual(self.vector_count("B", LARGE), 0)
        self.assertEqual(self.queue(), {(MODE_BATCH, STATE_SUBMITTED): 1})

    def test_a_row_of_another_partition_under_the_job_is_not_stored(self):
        self.ingest("a1", "apple orchard")
        self.sweep()
        self.ingest("b1", "banana grove", partition="B")
        (row_b,) = self.rag.pending.due(MODE_BATCH, "B", 10)
        self.rag.pending.mark_submitted([row_b], "job-1")
        self.batch.extra = [BatchResult(name, hash_vector("stolen", SMALL.dims), None, 1)
                            for name in self.sent_as("b1", partition="B")[1]]
        self.batch.complete("job-1")
        self.assertEqual(self.poll().stored, 1)
        self.assertEqual({w[0] for w in self.vectors.written}, {"A"})
        self.assertEqual((self.vector_count("B", SMALL), self.vector_count("B", LARGE)), (0, 0))

    def test_delete_partition_removes_that_partitions_text_vectors_rows_and_jobs_only(self):
        for partition in ("A", "B"):
            self.ingest("synced", "kept words here", partition=partition, mode=MODE_SYNC)
            self.ingest("flying", "words in a job", partition=partition)
        self.sweep()
        for partition in ("A", "B"):
            self.ingest("waiting", "words in the queue", partition=partition)
        job_a = next(j for j, sent in self.batch.sent_with.items() if sent[1] == "key-a")

        report = self.rag.delete_partition("A")
        self.assertEqual((report.text, report.vectors, report.pending, report.jobs), (3, 1, 2, 1))
        self.assertEqual(self.batch.cancelled, [job_a])
        self.assertEqual(self.rag.text.count("A"), 0)
        self.assertEqual(self.vector_count("A", SMALL), 0)
        self.assertEqual(self.keyword("words", "A"), [])

        self.assertEqual(self.rag.text.count("B"), 3)
        self.assertEqual(self.vector_count("B", LARGE), 1)
        self.assertEqual(self.queue(), {(MODE_BATCH, STATE_PENDING): 1, (MODE_BATCH, STATE_SUBMITTED): 1})
        self.assertEqual([row.partition for row in self.every_job()], ["B"])

        for job in self.batch.submitted:
            self.batch.complete(job.job_id)
        self.poll()
        self.assertEqual(self.vector_count("A", SMALL), 0)
        self.assertEqual(self.vector_count("B", LARGE), 2)
        self.assertEqual({w[0] for w in self.vectors.written if w[3] == "flying"}, {"B"})

    def test_delete_partition_without_queue_or_vector_stores(self):
        rag = self.make_rag(vectors=None, pending=None, jobs=None)
        rag.ingest(Doc("A", KIND, "n1", "alpha", 1))
        self.assertEqual(rag.delete_partition("A"), pipeline_ingest.DeleteReport(text=1))


class PartialResultsTest(PipelineCase):
    def test_an_item_with_a_failed_chunk_is_released_and_the_others_stored(self):
        self.ingest("n1", "alpha beta\n\ngamma delta")
        self.clock.advance(1)
        self.ingest("n2", "epsilon")
        self.sweep()
        self.batch.errors = {chunk("A", KIND, "n1", 1, 1)}
        self.batch.complete("job-1")
        polled = self.poll()
        self.assertEqual((polled.completed, polled.stored, polled.released), (1, 1, 1))
        self.assertEqual(sorted({w[3] for w in self.vectors.written}), ["n2"])
        self.assertEqual(self.vector_count(), 1)
        self.assertEqual(self.queue(), {(MODE_BATCH, STATE_PENDING): 1})
        self.assertEqual(self.job_ids(), [])

        self.batch.errors = set()
        self.assertEqual(self.sweep().due, 0)
        self.clock.advance(POLL)
        self.sweep()
        self.batch.complete("job-2")
        self.assertEqual(self.poll().stored, 1)
        self.assertEqual(self.vector_count(), 3)

    def test_an_item_with_a_missing_chunk_is_released(self):
        self.ingest("n1", "alpha beta\n\ngamma delta")
        self.sweep()
        self.batch.missing = {chunk("A", KIND, "n1", 1, 0)}
        self.batch.complete("job-1")
        polled = self.poll()
        self.assertEqual((polled.stored, polled.released), (0, 1))
        self.assertEqual(self.vectors.written, [])
        self.assertEqual(self.queue(), {(MODE_BATCH, STATE_PENDING): 1})


class EmbedPendingTest(PipelineCase):
    def queue_sync(self, *items):
        self.vendor.online = False
        for key, text in items:
            self.ingest(key, text, mode=MODE_SYNC)
            self.clock.advance(1)
        self.vendor.online = True

    def test_several_items_share_one_vendor_call(self):
        self.queue_sync(("n1", "alpha\n\nbeta"), ("n2", "gamma"), ("n3", "delta"))
        self.assertEqual(self.embed_pending(), EmbedReport(items=3, chunks=4))
        self.assertEqual(self.vendor.calls, [(4, "document")])
        self.assertEqual(self.vector_count(), 4)

    def test_a_call_holds_whole_items_up_to_the_vendor_limit(self):
        self.vendor.limits = lambda spec: Limits(max_inputs=2)
        self.queue_sync(("n1", "a1\n\na2\n\na3"), ("n2", "b1"), ("n3", "c1"))
        self.assertEqual(self.embed_pending().items, 3)
        self.assertEqual(self.vendor.calls, [(3, "document"), (2, "document")])

    def test_the_budget_counts_chunks_and_never_cuts_an_item(self):
        self.queue_sync(("n1", "a1\n\na2"), ("n2", "b1\n\nb2"), ("n3", "c1\n\nc2"))
        self.assertEqual(self.embed_pending(limit=3), EmbedReport(items=1, chunks=2))
        self.assertEqual(self.embed_pending(limit=4), EmbedReport(items=2, chunks=4))
        self.assertEqual(self.queue(), {})

    def test_the_first_item_is_embedded_whatever_its_size(self):
        self.queue_sync(("n1", "a1\n\na2\n\na3"))
        self.assertEqual(self.embed_pending(limit=1), EmbedReport(items=1, chunks=3))
        self.assertEqual(self.embed_pending(limit=0), EmbedReport())

    def test_the_default_budget_is_the_configured_pass(self):
        self.rag = self.make_rag(config=RagConfig(embed_pass_chunks=1))
        self.queue_sync(("n1", "alpha"), ("n2", "beta"))
        self.assertEqual(self.embed_pending().items, 1)

    def test_one_items_failure_does_not_stop_the_others(self):
        self.queue_sync(("n1", "alpha"), ("n2", "poison"), ("n3", "gamma"))
        working = self.vendor.embed

        def embed(texts, *, spec, key, input_type="document", groups=None):
            if any("poison" in t for t in texts):
                raise ValueError("cannot embed")
            return working(texts, spec=spec, key=key, input_type=input_type, groups=groups)

        self.vendor.embed = embed
        self.assertEqual(self.embed_pending(), EmbedReport(items=2, chunks=2, failed=1))
        self.assertEqual(sorted({w[3] for w in self.vectors.written}), ["n1", "n3"])
        self.assertEqual(self.queue(), {(MODE_SYNC, STATE_PENDING): 1})

    def test_a_store_failure_of_one_item_leaves_it_pending(self):
        self.queue_sync(("n1", "alpha"), ("n2", "beta"))
        self.vectors.fail_next = 2  # the two together, then the first
        self.assertEqual(self.embed_pending(), EmbedReport(items=1, chunks=1, failed=1))
        self.assertEqual(self.embed_pending(), EmbedReport())
        self.clock.advance(POLL)
        self.assertEqual(self.embed_pending(), EmbedReport(items=1, chunks=1))

    def test_an_embedder_that_goes_away_stops_its_partition_without_an_error(self):
        self.targets["B"] = EmbedTarget(LARGE.id, None)
        self.queue_sync(("a1", "alpha"), ("a2", "beta"))
        self.rag.pending.upsert(PendingItem("B", KIND, "b1", 1, MODE_SYNC))
        self.rag.text.put(Doc("B", KIND, "b1", "gamma", 1), [Chunk(0, "gamma")])
        working = self.vendor.embed

        def embed(texts, *, spec, key, input_type="document", groups=None):
            if key == "key-a":
                raise EmbedderUnavailable("no network")
            return working(texts, spec=spec, key=key, input_type=input_type, groups=groups)

        self.vendor.embed = embed
        self.assertEqual(self.embed_pending(), EmbedReport(items=1, chunks=1, waiting=2))
        self.assertEqual(self.vector_count("B", LARGE), 1)
        self.assertEqual(self.queue(), {(MODE_SYNC, STATE_PENDING): 2})

    def test_a_rejected_key_fails_the_call_once_and_stops_the_partition(self):
        self.vendor.limits = lambda spec: Limits(max_inputs=1)
        self.queue_sync(("n1", "alpha"), ("n2", "beta"), ("n3", "gamma"))
        calls = []

        def embed(texts, *, spec, key, input_type="document", groups=None):
            calls.append(len(texts))
            raise EmbeddingError("key_rejected")

        self.vendor.embed = embed
        self.assertEqual(self.embed_pending(), EmbedReport(waiting=2, failed=1))
        self.assertEqual(calls, [1])

    def test_a_wrong_number_of_vectors_is_a_failure(self):
        self.queue_sync(("n1", "alpha\n\nbeta"))
        working = self.vendor.embed

        def embed(texts, *, spec, key, input_type="document", groups=None):
            return working(texts[:1], spec=spec, key=key, input_type=input_type, groups=[1])

        self.vendor.embed = embed
        self.assertEqual(self.embed_pending(), EmbedReport(failed=1))
        self.assertEqual(self.vectors.written, [])


class UsageAndMetricsTest(PipelineCase):
    def test_usage_is_reported_per_sync_call_and_once_per_batch_job(self):
        self.targets["B"] = EmbedTarget(LARGE.id, "key-b")
        self.ingest("a1", "alpha beta\n\ngamma", mode=MODE_SYNC)
        self.assertEqual(self.usage, [("A", SMALL.id, tokens_of("alpha beta", "gamma"), 1, "document")])

        self.ingest("b1", "one two three\n\nfour", partition="B")
        self.ingest("b2", "five six", partition="B")
        self.sweep()
        self.assertEqual(len(self.usage), 1)
        self.batch.complete("job-1")
        self.poll()
        self.assertEqual(self.usage[1:], [("B", LARGE.id, 6, 1, "document")])

    def test_usage_counts_what_the_vendor_billed_even_for_dropped_results(self):
        self.ingest("n1", "alpha beta")
        self.sweep()
        self.rag.delete("A", KIND, "n1")
        self.batch.complete("job-1")
        self.poll()
        self.assertEqual(self.usage, [("A", SMALL.id, 2, 1, "document")])

    def test_a_usage_sink_that_fails_does_not_stop_the_pipeline(self):
        def broken(*call):
            raise RuntimeError("usage table down")

        self.rag.on_usage = broken
        self.assertTrue(self.ingest("n1", "alpha", mode=MODE_SYNC).embedded)

    def test_a_usage_sink_is_told_what_was_paid_for_when_it_asks(self):
        told = []

        def with_mode(partition, spec, tokens, calls, input_type, mode):
            told.append((tokens, input_type, mode))

        def by_keyword(*call, mode="unknown"):
            told.append((call[2], call[4], mode))

        @functools.wraps(with_mode)
        def wrapped(*args, **kwargs):
            return with_mode(*args, **kwargs)

        for sink in (with_mode, by_keyword, wrapped, functools.partial(with_mode)):
            with self.subTest(sink=sink):
                self.setUp()
                self.rag.on_usage = sink
                self.ingest("n1", "alpha beta")
                self.sweep()
                self.batch.complete("job-1")
                self.poll()
                self.ingest("n2", "gamma", mode=MODE_SYNC)
                self.rag.search(["A"], "one two three", targets=self.targets)
                self.assertEqual(told, [(2, "document", MODE_BATCH), (1, "document", MODE_SYNC), (3, "query", MODE_SYNC)])
                told.clear()

    def test_what_a_sweep_embeds_itself_is_no_batch_job(self):
        told = []
        self.rag.on_usage = lambda *call, mode: told.append(mode)
        self.vendor.batch = None
        self.ingest("n1", "alpha beta")
        self.sweep()
        self.assertEqual(told, [MODE_SYNC])

    def test_a_usage_sink_that_does_not_ask_is_called_as_ever(self):
        told = []

        def of_five(partition, spec, tokens, calls, input_type):
            told.append((partition, tokens, input_type))

        def that_calls_it_mode(partition, spec, tokens, calls, mode):
            told.append((partition, tokens, mode))

        def of_any(*args, **kwargs):
            self.assertEqual(kwargs, {})
            told.append((args[0], args[2], args[4]))

        @functools.wraps(that_calls_it_mode)
        def wrapped(*args):
            return that_calls_it_mode(*args)

        for sink in (of_five, that_calls_it_mode, of_any, wrapped, lambda *a: of_five(*a), mock.Mock(side_effect=of_any)):
            with self.subTest(sink=sink):
                self.setUp()
                self.rag.on_usage = sink
                self.ingest("n1", "alpha beta")
                self.sweep()
                self.batch.complete("job-1")
                self.poll()
                self.assertEqual(told, [("A", 2, "document")])
                self.assertEqual(self.sink.total(metrics.ADAPTER_ERRORS, operation="on_usage"), 0)
                told.clear()

    def test_the_fallback_reports_its_tokens_once(self):
        self.vendor.batch = None
        self.ingest("n1", "alpha beta\n\ngamma")
        self.sweep()
        self.assertEqual(self.usage, [("A", SMALL.id, 3, 1, "document")])

    def test_metrics_of_a_batch_lifecycle(self):
        created = "2023-11-14T22:13:10Z"
        doc = Doc("A", KIND, "n1", "alpha beta\n\ngamma", 1, created_at=created)
        self.rag.ingest(doc, target=self.targets["A"], saved_at=self.clock() - 2.5, now=self.clock())
        self.assertEqual(self.sink.total(metrics.CHUNKS_WRITTEN, store="text", kind=KIND), 2)
        (lag,) = self.sink.observations[(metrics.TEXT_INDEX_LAG, (("kind", KIND),))]
        self.assertAlmostEqual(lag, 2.5)

        self.clock.advance(60)
        self.sweep()
        self.assertEqual(self.sink.total(metrics.BATCH_JOBS, state="submitted", vendor="hash"), 1)
        self.assertEqual(self.sink.observations[(metrics.PENDING_ITEMS, (("mode", "batch"), ("state", "submitted")))],
                         [1])
        self.clock.advance(600)
        self.batch.complete("job-1")
        self.poll()
        self.assertEqual(self.sink.total(metrics.BATCH_JOBS, state="completed", vendor="hash"), 1)
        self.assertEqual(self.sink.observations[(metrics.BATCH_JOB_AGE, (("vendor", "hash"),))], [600.0])
        self.assertEqual(self.sink.total(metrics.CHUNKS_WRITTEN, store="vectors", kind=KIND), 2)
        self.assertEqual(self.sink.observations[(metrics.VECTOR_INDEX_LAG, (("kind", KIND), ("mode", "batch")))], [660.0])

        self.rag.delete("A", KIND, "n1")
        self.assertEqual(self.sink.total(metrics.CHUNKS_DELETED, store="text", kind=KIND), 2)
        self.assertEqual(self.sink.total(metrics.CHUNKS_DELETED, store="vectors", kind=KIND), 2)

    def test_metrics_of_failures_and_the_cutoff(self):
        self.batch.refuse_keys = {"key-a"}
        self.ingest("n1", "alpha")
        self.sweep()
        self.assertEqual(self.sink.total(metrics.BATCH_JOBS, state="submit_failed", vendor="hash"), 1)
        self.batch.refuse_keys = set()
        self.sweep()
        self.batch.fail("job-2")
        self.poll()
        self.assertEqual(self.sink.total(metrics.BATCH_JOBS, state="failed", vendor="hash"), 1)
        self.sweep()
        self.clock.advance(LATE)
        self.poll()
        self.assertEqual(self.sink.total(metrics.BATCH_JOBS, state="abandoned", vendor="hash"), 1)
        self.assertEqual(self.sink.total(metrics.CHUNKS_WRITTEN, store="vectors", kind=KIND), 1)
        self.assertLessEqual(self.sink.names(), metrics.NAMES)

    def test_the_lag_is_from_the_save_and_an_unknown_one_is_left_out(self):
        self.ingest("n1", "an old item, edited now", created_at="2019-01-01T00:00:00Z")
        self.assertNotIn(metrics.TEXT_INDEX_LAG, self.sink.names())
        self.rag.ingest(Doc("A", KIND, "n2", "from a clock ahead of ours", 1), saved_at=self.clock() + 60, now=self.clock())
        self.assertEqual(self.sink.observations[(metrics.TEXT_INDEX_LAG, (("kind", KIND),))], [0.0])

    def test_an_embedded_query_is_usage_too(self):
        self.assertEqual(len(self.rag.embed_query("A", self.targets["A"], "alpha beta")), SMALL.dims)
        self.assertEqual(self.usage, [("A", SMALL.id, 2, 1, "query")])


class LogHygieneTest(PipelineCase):
    with_records = True

    def test_no_text_key_or_id_reaches_a_log_line(self):
        secret = ("CUSTOMER-7781", "note-key-5512", "zanzibar", "sk-live-99", "job-")
        self.targets = {secret[0]: EmbedTarget(SMALL.id, secret[3])}

        def ingest(key, text, **kwargs):
            return self.ingest(key, text, partition=secret[0], **kwargs)

        with self.assertLogs("encoding_library", level=logging.DEBUG) as logs:
            logging.getLogger("encoding_library").debug("start")
            self.vendor.online = False
            ingest(secret[1], f"{secret[2]} words", mode=MODE_SYNC)
            self.embed_pending()
            self.vendor.online = True
            self.batch.refuse_keys = {secret[3]}
            ingest(secret[1] + "-b", f"{secret[2]} again")
            self.sweep()
            self.batch.refuse_keys = set()
            self.sweep()
            self.batch.errors = {chunk(secret[0], KIND, secret[1] + "-b", 1, 0)}
            self.batch.complete("job-2")
            self.vectors.fail_next = 5
            self.poll()
            self.clock.advance(HOUR)
            self.embed_pending()
            self.sweep()
            self.clock.advance(HOUR)
            self.vectors.fail_next = 0
            self.sweep()
            self.batch.fail(self.batch.submitted[1].job_id)
            self.poll()
            self.clock.advance(LATE)
            self.poll()
            self.rag.delete_partition(secret[0])
        text = "\n".join(logs.output)
        for value in secret:
            self.assertNotIn(value, text)
        self.assertIn("code=", text)


class SameVectorsTest(PipelineCase):
    """An item's vectors do not depend on the path that made them."""
    TEXTS = ["revenue grew this quarter", "it was the third rise in a row", "costs did not move"]

    def expected(self):
        return hash_vectors(self.TEXTS, self.specs[0], [len(self.TEXTS)])

    def stored(self, key):
        return [self.vectors.stored[("A", KIND, key, n)] for n in range(len(self.TEXTS))]

    def test_batch_sync_the_worker_and_the_cutoff_store_the_same(self):
        text = "\n\n".join(self.TEXTS)
        self.ingest("by-batch", text)
        self.ingest("beside-it", "another document entirely")
        self.sweep()
        self.batch.complete("job-1")
        self.assertEqual(self.poll().stored, 2)
        self.ingest("by-sync", text, mode=MODE_SYNC)
        self.vendor.online = False
        self.ingest("by-worker", text, mode=MODE_SYNC)
        self.ingest("beside-the-worker", "yet another document", mode=MODE_SYNC)
        self.vendor.online = True
        self.assertEqual(self.embed_pending().items, 2)
        self.ingest("by-cutoff", text)
        self.ingest("beside-the-cutoff", "one more document")
        self.sweep()
        self.clock.advance(LATE)
        self.assertEqual(self.poll().overdue.items, 2)
        for key in ("by-batch", "by-sync", "by-worker", "by-cutoff"):
            with self.subTest(key=key):
                self.assertEqual(self.stored(key), self.expected())

    def test_an_oversize_item_stores_the_same(self):
        text = "\n\n".join(self.TEXTS)
        self.batch.limits = BatchLimits(max_inputs=2, max_bytes=1_000_000, completion_window_hours=12.0)
        self.ingest("oversize", text)
        self.assertEqual(self.sweep().oversize, 1)
        self.assertEqual(self.stored("oversize"), self.expected())

    def test_a_sweep_without_a_batch_endpoint_stores_the_same(self):
        self.vendor.batch = None
        self.ingest("n1", "\n\n".join(self.TEXTS))
        self.ingest("n2", "another document entirely")
        self.assertEqual(self.sweep().stored, 2)
        self.assertEqual(self.stored("n1"), self.expected())


class GroupsTest(PipelineCase):
    def record_calls(self):
        calls = []
        working = self.vendor.embed

        def embed(texts, *, spec, key, input_type="document", groups=None):
            calls.append((list(texts), groups))
            return working(texts, spec=spec, key=key, input_type=input_type, groups=groups)

        self.vendor.embed = embed
        return calls

    def test_every_synchronous_call_says_which_chunks_are_one_item(self):
        calls = self.record_calls()
        self.vendor.limits = lambda spec: Limits(max_inputs=4)
        self.ingest("s1", "a\n\nb", mode=MODE_SYNC)
        for key, size in (("p1", 2), ("p2", 1), ("p3", 3), ("p4", 9)):
            self.rag.text.put(Doc("A", KIND, key, "", 1), [Chunk(n, f"{key} {n}") for n in range(size)])
            self.rag.pending.upsert(PendingItem("A", KIND, key, 1, MODE_SYNC, queued_at=self.clock()))
            self.clock.advance(1)
        self.assertEqual(self.embed_pending().items, 4)
        self.assertEqual([groups for _, groups in calls], [[2], [2, 1], [3], [9]])
        for texts, groups in calls:
            self.assertEqual(sum(groups), len(texts))

    def test_every_batch_input_names_its_item(self):
        self.ingest("n1", "alpha\n\nbeta")
        self.clock.advance(1)
        self.ingest("n2", "gamma")
        self.sweep()
        one, two = self.sent_as("n1")[0], self.sent_as("n2")[0]
        self.assertEqual([(i.group, i.text) for i in self.batch.inputs["job-1"]],
                         [(one, "alpha"), (one, "beta"), (two, "gamma")])


class ResultShapesTest(PipelineCase):
    def flying(self):
        """Two items in one job, whose results are told apart by the caller."""
        self.ingest("n1", "alpha beta\n\ngamma delta")
        self.clock.advance(1)
        self.ingest("n2", "epsilon")
        self.sweep()
        self.batch.complete("job-1")
        return self.sent_as("n1")

    def answer(self, *results):
        """The job answers these for n1, and n2 as it should."""
        _, (n2,) = self.sent_as("n2")
        self.batch.results = lambda job, key: iter([*results, BatchResult(n2, hash_vector("epsilon", SMALL.dims), None, 1)])

    def errors(self, code):
        return self.sink.total(metrics.ADAPTER_ERRORS, adapter="pipeline", operation="result", code=code)

    def assert_n1_waits_again(self, code):
        polled = self.poll()
        self.assertEqual((polled.completed, polled.stored, polled.released, polled.errors), (1, 1, 1, 1))
        self.assertEqual({w[3] for w in self.vectors.written}, {"n2"})
        self.assertEqual(self.rows(), [("n1", 1, STATE_PENDING)])
        self.assertEqual(self.errors(code), 1)

    def test_results_by_input_and_by_group_are_both_put_in_place(self):
        vectors = [hash_vector(word, SMALL.dims) for word in ("one", "two")]
        for shape in ("input", "group"):
            with self.subTest(shape=shape):
                group, inputs = self.flying()
                names = [(inputs[n], None) if shape == "input" else (group, n) for n in range(2)]
                self.answer(*(BatchResult(name, vectors[n], None, 1, index) for n, (name, index) in reversed(
                    list(enumerate(names)))))
                self.assertEqual(self.poll().stored, 2)
                self.assertEqual([self.vectors.stored[("A", KIND, "n1", n)] for n in range(2)], vectors)
                self.setUp()

    def test_an_error_of_the_whole_document_fails_the_whole_item(self):
        group, _ = self.flying()
        self.answer(BatchResult(group, None, "too_long"))
        self.assert_n1_waits_again("result_failed")

    def test_an_error_after_a_good_chunk_fails_the_whole_item(self):
        group, _ = self.flying()
        self.answer(BatchResult(group, hash_vector("one", SMALL.dims), None, 1, 0), BatchResult(group, None, "failed"))
        self.assert_n1_waits_again("result_failed")

    def test_an_index_outside_the_item_is_an_error(self):
        for index in (2, -1, 10 ** 9, "0", True, None):
            with self.subTest(index=index):
                group, _ = self.flying()
                good = hash_vector("one", SMALL.dims)
                self.answer(BatchResult(group, good, None, 1, 0), BatchResult(group, good, None, 1, index),
                            BatchResult(group, good, None, 1, 1))
                self.assert_n1_waits_again("result_misplaced")
                self.setUp()

    def test_an_index_beside_an_inputs_own_id_is_an_error(self):
        _, inputs = self.flying()
        self.answer(BatchResult(inputs[0], hash_vector("one", SMALL.dims), None, 1, 0))
        self.assert_n1_waits_again("result_misplaced")

    def test_a_vector_of_another_length_is_never_stored(self):
        self.flying()
        self.batch.short = {chunk("A", KIND, "n1", 1, 1)}
        self.vendor.embed = lambda texts, **kw: EmbedResult([[1.0] * 3 for _ in texts], 1, 1)
        self.assert_n1_waits_again("wrong_dims")
        self.assertEqual([(row.mode, row.attempts) for row in self.every_row()], [(MODE_SYNC, 2)])

    def test_a_synchronous_vector_of_another_length_is_never_stored(self):
        self.vendor.embed = lambda texts, **kw: EmbedResult([[1.0] * 3 for _ in texts], 1, 1)
        report = self.ingest("n1", "alpha", mode=MODE_SYNC)
        self.assertEqual((report.embedded, report.queued), (False, True))
        self.assertEqual([row.attempts for row in self.every_row()], [1])
        self.clock.advance(POLL)
        self.assertEqual(self.embed_pending(), EmbedReport(failed=1))
        self.assertEqual(self.vectors.written, [])
        self.assertEqual(self.queue(), {(MODE_SYNC, STATE_PENDING): 1})


class EndedEarlyTest(PipelineCase):
    """A failed or expired job may hold results that were paid for."""

    def flying(self):
        self.ingest("n1", "alpha beta\n\ngamma delta")
        self.ingest("n2", "epsilon")
        self.ingest("n3", "zeta")
        self.sweep()
        self.batch.finished = {chunk("A", KIND, "n1", 1, 0), chunk("A", KIND, "n2", 1, 0)}

    def test_complete_items_are_stored_and_the_rest_released(self):
        for end in ("expire", "fail"):
            with self.subTest(end=end):
                self.flying()
                getattr(self.batch, end)("job-1")
                polled = self.poll()
                self.assertEqual((polled.failed, polled.completed, polled.stored, polled.released), (1, 0, 1, 2))
                self.assertEqual({w[3] for w in self.vectors.written}, {"n2"})
                self.assertEqual(self.rows(), [("n1", 1, STATE_PENDING), ("n3", 1, STATE_PENDING)])
                self.assertEqual(self.usage, [("A", SMALL.id, 3, 1, "document")])
                self.assertEqual(self.batch.discarded, ["job-1"])
                self.assertEqual(self.sink.total(metrics.ITEMS_RELEASED, code=f"{end}{'d' if end == 'expire' else 'ed'}"), 2)
                self.setUp()

    def test_results_that_cannot_be_read_release_everything(self):
        self.flying()
        self.batch.expire("job-1")

        def broken(job, *, key):
            raise EmbeddingError("bad_response")

        self.batch.results = broken
        polled = self.poll()
        self.assertEqual((polled.failed, polled.stored, polled.released, polled.retry), (1, 0, 3, 0))
        self.assertEqual((self.job_ids(), self.usage, self.batch.discarded), ([], [], ["job-1"]))

    def test_a_store_that_fails_keeps_what_was_paid_for(self):
        self.flying()
        self.batch.expire("job-1")
        self.vectors.fail_next = 1
        self.assertEqual((self.poll().retry, self.job_ids(), self.batch.discarded), (1, ["job-1"], []))
        self.clock.advance(POLL)
        polled = self.poll()
        self.assertEqual((polled.stored, polled.released), (1, 2))

    def test_a_job_with_nothing_to_show_is_no_usage(self):
        self.flying()
        self.batch.finished = set()
        self.batch.fail("job-1")
        self.assertEqual(self.poll().released, 3)
        self.assertEqual((self.usage, self.batch.discarded), ([], ["job-1"]))


class ReleaseCodesTest(PipelineCase):
    """Why items came back to the queue is counted, one code an item."""

    def released(self):
        return {dict(labels)["code"]: count for (name, labels), count in self.sink.counts.items()
                if name == metrics.ITEMS_RELEASED}

    def flying(self, items=6):
        for n in range(items):
            self.ingest(f"n{n}", f"word{n} one\n\nword{n} two")
            self.clock.advance(1)
        self.sweep()
        return [chunk("A", KIND, f"n{n}", 1, 1) for n in range(items)]

    def test_every_reason_has_its_code(self):
        inputs = self.flying()
        self.batch.missing = {inputs[0]}
        self.batch.short = {inputs[1]}
        self.batch.errors = {inputs[2]}
        real = self.batch.results

        def results(job, *, key):
            for result in real(job, key=key):
                yield dataclasses.replace(result, vector=None, error=named[result.custom_id, result.index]) \
                    if (result.custom_id, result.index) in named else result

        def name(n):
            group, names = self.sent_as(f"n{n}")
            return (group, 1) if self.contextual else (names[1], None)

        named = {name(3): "http_400", name(4): "Your text 'word4' is refused"}
        self.batch.results = results
        self.batch.complete("job-1")
        polled = self.poll()
        self.assertEqual((polled.stored, polled.released, polled.overdue), (1, 5, EmbedReport(items=2, chunks=4)))
        self.assertEqual(self.released(), {"result_missing": 1, "wrong_dims": 1, "result_failed": 2, "http_400": 1})

    def test_a_job_taken_back_is_the_reason(self):
        self.flying(2)
        self.clock.advance(LATE)
        self.poll()
        self.assertEqual(self.released(), {"abandoned": 2})

    def test_items_stored_or_dropped_are_not_counted(self):
        self.flying(3)
        self.rag.delete("A", KIND, "n0")
        self.batch.complete("job-1")
        self.poll()
        self.assertEqual(self.released(), {})


class DiscardTest(PipelineCase):
    """What the vendor holds of a job is deleted last, and only then."""

    def setUp(self):
        super().setUp()
        self.events: list[str] = []
        for target, name in ((self.vectors, "upsert"), (self.rag.pending, "settle"), (self.rag.pending, "release"),
                             (self.rag.jobs, "finish"), (self.batch, "cancel"), (self.batch, "discard")):
            self._note(target, name)
        change = self.rag.jobs.change

        def ending(row, new):
            if new.phase == PHASE_ENDED:
                self.events.append("end")
            return change(row, new)

        self.rag.jobs.change = ending

    def _note(self, target, name):
        real = getattr(target, name)

        def call(*args, **kwargs):
            self.events.append(name)
            return real(*args, **kwargs)

        setattr(target, name, call)

    def test_the_order_is_store_settle_release_end_discard_finish(self):
        self.ingest("n1", "alpha")
        self.ingest("n2", "beta")
        self.sweep()
        self.batch.errors = {chunk("A", KIND, "n2", 1, 0)}
        self.batch.complete("job-1")
        self.events.clear()
        self.assertEqual(self.poll().completed, 1)
        self.assertEqual(self.events, ["upsert", "settle", "release", "end", "discard", "finish"])
        self.assertEqual(self.batch.discarded, ["job-1"])

    def test_an_abandoned_job_is_discarded_after_its_cancel(self):
        self.ingest("n1", "alpha")
        self.sweep()
        self.clock.advance(LATE)
        self.poll()
        self.assertEqual(self.events, ["cancel", "release", "end", "discard", "finish", "upsert", "settle"])

    def test_a_job_that_stays_for_the_next_poll_is_not_discarded(self):
        self.ingest("n1", "alpha")
        self.sweep()
        self.batch.complete("job-1")
        self.vectors.fail_next = 1
        self.assertEqual(self.poll().retry, 1)
        self.assertEqual(self.batch.discarded, [])
        self.clock.advance(POLL)
        self.assertEqual(self.poll().stored, 1)
        self.assertEqual(self.batch.discarded, ["job-1"])

    def refusing(self, *answers):
        """The vendor answers its next deletions like this: an exception is raised."""
        real, left = self.batch.discard, list(answers)

        def discard(job, *, key):
            answer = left.pop(0) if left else None
            if isinstance(answer, Exception):
                raise answer
            return real(job, key=key) if answer is None else answer

        self.batch.discard = discard

    def test_a_deletion_the_vendor_refuses_is_made_again_until_it_is_done(self):
        self.ingest("n1", "alpha")
        self.sweep()
        self.batch.complete("job-1")
        self.refusing(RuntimeError("no"), False, False)
        polled = self.poll()
        self.assertEqual((polled.completed, polled.stored, polled.errors, polled.undiscarded), (1, 1, 0, 1))
        self.assertEqual((self.queue(), self.job_ids(), self.ended_ids(), self.not_discarded()), ({}, [], ["job-1"], 0))
        polled = self.poll()
        self.assertEqual((polled.jobs, polled.undiscarded, polled.completed), (0, 0, 0))
        for wait, undiscarded, counted in ((1, 1, 0), (2, 1, 1), (4, 0, 1)):
            self.clock.advance(wait * POLL)
            self.assertEqual((self.poll().undiscarded, self.not_discarded()), (undiscarded, counted))
        self.assertEqual((self.batch.discarded, self.every_job()), (["job-1"], []))
        self.assertEqual(self.sink.total(metrics.BATCH_JOBS, state="completed"), 1)
        self.assertEqual(len(self.usage), 1)

    def test_what_nobody_can_delete_is_forgotten_when_the_vendor_has_deleted_it_itself(self):
        self.ingest("n1", "alpha")
        self.sweep()
        self.batch.complete("job-1")
        self.refusing(*[False] * 1000)
        for _ in range(60):
            self.poll()
            self.assertEqual(self.ended_ids(), ["job-1"])
            self.clock.advance(12 * HOUR)
        self.poll()
        self.clock.advance(12 * HOUR)
        self.poll()
        self.assertEqual((self.every_job(), self.not_discarded()), ([], 1))

    def test_a_partition_deleted_with_its_target_has_its_jobs_deleted_at_the_vendor(self):
        self.ingest("n1", "alpha")
        self.sweep()
        self.events.clear()
        report = self.delete_partition()
        self.assertEqual((report.jobs, report.undiscarded), (1, 0))
        self.assertEqual(self.events, ["end", "cancel", "discard", "finish"])
        self.assertEqual(self.sink.total(metrics.BATCH_JOBS, state="abandoned"), 1)
        self.assertEqual(self.delete_partition(), pipeline_ingest.DeleteReport())

    def delete_partition(self, target="A"):
        return self.rag.delete_partition("A", target=self.targets.get(target), now=self.clock())

    def test_a_partition_deleted_without_a_target_keeps_its_jobs_until_there_is_one(self):
        self.ingest("n1", "alpha")
        self.sweep()
        for _ in range(2):
            report = self.delete_partition(target=None)
            self.assertEqual((report.jobs, report.undiscarded), (1, 1))
        self.assertEqual((self.batch.discarded, self.job_ids(), self.ended_ids()), ([], [], ["job-1"]))
        report = self.delete_partition()
        self.assertEqual((report.jobs, report.undiscarded), (1, 0))
        self.assertEqual((self.batch.discarded, self.every_job()), (["job-1"], []))

    def test_a_deletion_that_fails_half_way_is_completed_by_the_same_call(self):
        """Whatever fails: the repeated call finds what is left, and says when something still is."""
        steps = {"remove_partition": lambda: self.rag.text, "cancel_partition": lambda: self.rag.pending,
                 "delete": lambda: self.vectors, "of_partition": lambda: self.rag.jobs, "change": lambda: self.rag.jobs,
                 "cancel": lambda: self.batch, "discard": lambda: self.batch, "finish": lambda: self.rag.jobs}
        for name, before in itertools.product(steps, (True, False)):
            with self.subTest(fails=name, before=before):
                self.setUp()
                target = steps[name]()
                self.ingest("n1", "alpha", mode=MODE_SYNC)
                self.ingest("n2", "beta")
                self.sweep()

                def fail():
                    raise ConnectionError("down")

                once(target, name, fail, before=before)
                try:
                    report = self.delete_partition()
                    self.assertEqual(report.undiscarded, len(self.ended_ids()))
                except ConnectionError:
                    pass
                report = self.delete_partition()
                self.assertEqual(report.undiscarded, 0)
                self.assertEqual((self.rag.text.count("A"), self.queue(), self.vector_count(), self.every_job()),
                                 (0, {}, 0, []))
                self.assertEqual(self.batch._jobs[self.batch.submitted[0].job_id]["inputs"], [])


class ParentRecords:
    """A record store that keys an item under its parent, as the cloud's keys
    a message under its conversation: asked without it, it cannot answer."""

    def __init__(self, parents):
        self.parents = dict(parents)
        self.asked: list = []

    def exists(self, partition, kind, key, version=None, parent=None):
        self.asked.append((key, parent))
        if key in self.parents and parent != self.parents[key]:
            raise LookupError("RECORD_PARENT_UNKNOWN")
        return key in self.parents


class RecordParentTest(PipelineCase):
    """The item's parent goes with every record check, and a check that fails is not "gone"."""

    def setUp(self):
        super().setUp()
        self.rag.records = ParentRecords({"m1": "conv-1", "m2": "conv-2"})

    def ingest_both(self, mode=None, wrong=None):
        for key, parent in (("m1", "conv-1"), ("m2", "conv-2")):
            self.ingest(key, f"words of {key}", parent=parent, mode=mode)
            self.clock.advance(1)
        if wrong is not None:
            self.rag.records.parents["m1"] = wrong

    def assert_m1_is_untouched(self, state):
        self.assertEqual(self.keyword("m1"), ["m1"])
        self.assertEqual(self.rows(), [("m1", 1, state)])
        self.assertEqual({w[3] for w in self.vectors.written}, {"m2"})

    def test_the_parent_is_passed_on_every_path(self):
        self.ingest_both()
        self.sweep()
        self.batch.complete("job-1")
        self.assertEqual(self.poll().stored, 2)
        self.vendor.online = False
        self.ingest("m1", "newer words", 2, parent="conv-1", mode=MODE_SYNC)
        self.vendor.online = True
        self.assertEqual(self.embed_pending().items, 1)
        self.ingest("m2", "newer words", 2, parent="conv-2")
        self.sweep()
        self.clock.advance(LATE)
        self.assertEqual(self.poll().overdue.items, 1)
        self.vendor.batch = None
        self.ingest("m2", "newest words", 3, parent="conv-2")
        self.assertEqual(self.sweep().stored, 1)
        self.assertEqual(set(self.rag.records.asked), {("m1", "conv-1"), ("m2", "conv-2")})

    def test_a_failed_check_in_a_poll_keeps_the_item_and_stores_the_others(self):
        self.ingest_both()
        self.sweep()
        self.rag.records.parents["m1"] = "conv-9"
        self.batch.complete("job-1")
        polled = self.poll()
        self.assertEqual((polled.stored, polled.dropped, polled.errors, polled.released), (1, 0, 1, 1))
        self.assert_m1_is_untouched(STATE_PENDING)
        self.assertEqual(self.sink.total(metrics.ADAPTER_ERRORS, adapter="pipeline", operation="store", code="LookupError"), 1)
        self.rag.records.parents["m1"] = "conv-1"
        self.clock.advance(POLL)
        self.sweep()
        self.batch.complete("job-2")
        self.assertEqual((self.poll().stored, self.queue()), (1, {}))

    def test_a_failed_check_in_a_sweep_keeps_the_row_and_buys_nothing(self):
        self.vendor.batch = None
        self.ingest_both(wrong="conv-9")
        swept = self.sweep()
        self.assertEqual((swept.stored, swept.dropped, swept.failed), (1, 0, 1))
        self.assert_m1_is_untouched(STATE_PENDING)
        self.assertEqual(self.vendor.calls, [(1, "document")])

    def test_a_record_store_that_is_away_is_no_items_failure(self):
        self.ingest_both()
        self.sweep()
        self.batch.complete("job-1")

        def away(*args, **kwargs):
            raise TimeoutError("no answer")

        answering, self.rag.records.exists = self.rag.records.exists, away
        self.assertEqual((self.poll().retry, self.job_ids()), (1, ["job-1"]))
        self.assertEqual({row.attempts for row in self.every_row()}, {0})
        self.rag.records.exists = answering
        self.clock.advance(POLL)
        self.assertEqual(self.poll().stored, 2)
        self.assertEqual(len(self.batch.submitted), 1)

    def test_a_failed_check_in_the_worker_and_past_the_cutoff_keeps_the_row_and_embeds_nothing(self):
        self.vendor.online = False
        self.ingest_both(mode=MODE_SYNC, wrong="conv-9")
        self.vendor.online = True
        self.assertEqual(self.embed_pending(), EmbedReport(items=1, chunks=1, failed=1))
        self.assert_m1_is_untouched(STATE_PENDING)
        self.clock.advance(LATE)
        self.assertEqual(self.poll().overdue, EmbedReport(failed=1))
        self.assert_m1_is_untouched(STATE_PENDING)
        self.assertEqual(self.vendor.calls, [(1, "document")])


class OneCustomerNeverHoldsTheOthersTest(PipelineCase):
    def setUp(self):
        super().setUp()
        self.rag = self.make_rag(config=RagConfig(sweep_max_items=4, embed_pass_chunks=4))
        self.targets["B"] = EmbedTarget(SMALL.id, "key-b")

    def queue_a_then_b(self, count=10, mode=None):
        for n in range(count):
            self.ingest(f"a{n}", f"word{n}", mode=mode)
            self.clock.advance(1)
        self.ingest("b1", "banana", partition="B", mode=mode)
        self.clock.advance(1)

    def test_a_backlog_without_a_target_does_not_hide_the_rows_behind_it(self):
        self.queue_a_then_b()
        self.targets.pop("A")
        swept = self.sweep()
        self.assertEqual((swept.submitted, swept.waiting, swept.passed_over), (1, 0, 1))
        self.assertEqual([row.partition for row in self.every_job()], ["B"])

    def test_a_backlog_whose_submit_fails_does_not_either(self):
        self.queue_a_then_b()
        self.batch.refuse_keys = {"key-a"}
        self.assertEqual([row.partition for row in (self.sweep(), self.every_job())[1]], ["B"])

    def test_nor_does_one_past_the_cutoff_or_in_the_worker(self):
        for mode in (MODE_BATCH, MODE_SYNC):
            with self.subTest(mode=mode):
                self.vendor.online = False
                self.queue_a_then_b(mode=mode)
                self.vendor.online = True
                target = self.targets.pop("A")
                if mode == MODE_BATCH:
                    self.clock.advance(LATE)
                    self.assertEqual(self.poll().overdue.items, 1)
                else:
                    self.assertEqual(self.embed_pending().items, 1)
                self.assertEqual({w[0] for w in self.vectors.written}, {"B"})
                self.targets["A"] = target
                self.setUp()

    def test_rows_in_a_young_job_do_not_hide_overdue_ones(self):
        self.queue_a_then_b()
        self.targets.pop("B")
        self.clock.advance(11.5 * HOUR)
        self.sweep()
        self.sweep()
        self.sweep()
        self.targets["B"] = EmbedTarget(SMALL.id, "key-b")
        self.clock.advance(HOUR)
        polled = self.poll()
        self.assertEqual((polled.running, polled.abandoned, polled.overdue.items), (3, 0, 1))
        self.assertEqual({w[0] for w in self.vectors.written}, {"B"})

    def test_an_item_that_always_fails_leaves_the_budget_to_the_others(self):
        self.ingest("poison", "\n\n".join(f"poison {n}" for n in range(9)), mode=MODE_BATCH)
        self.clock.advance(1)
        self.queue_a_then_b(2)
        working = self.vendor.embed

        def embed(texts, **kwargs):
            if any("poison" in text for text in texts):
                raise ValueError("cannot embed")
            return working(texts, **kwargs)

        self.vendor.embed = embed
        self.clock.advance(LATE)
        self.assertEqual(self.poll().overdue, EmbedReport(items=3, chunks=3, failed=1))
        self.assertEqual(self.rows(), [("poison", 1, STATE_PENDING)])

    def test_a_dead_vector_store_takes_a_bounded_part_of_a_poll(self):
        self.rag = self.make_rag()
        self.queue_a_then_b(40)
        self.sweep()
        for job in self.batch.submitted:
            self.batch.complete(job.job_id)
        tried, now = [], [0.0]
        working = self.vectors.upsert

        def upsert(partition, kind, spec, rows):
            if partition == "A":
                tried.append(partition)
                now[0] += 12.0
                raise TimeoutError("no answer")
            return working(partition, kind, spec, rows)

        self.vectors.upsert = upsert
        with mock.patch.object(pipeline_batch, "_timer", lambda: now[0]):
            polled = self.poll()
        self.assertEqual(len(tried), 3)
        self.assertEqual((polled.stored, polled.retry), (1, 1))
        self.assertEqual({w[0] for w in self.vectors.written}, {"B"})
        self.vectors.upsert = working
        self.clock.advance(POLL)
        self.assertEqual(self.poll().stored, 40)

    def test_a_store_that_refuses_at_once_is_left_after_a_run_of_failures(self):
        for limit in (25, 7):
            with self.subTest(limit=limit):
                self.setUp()
                self.rag = self.make_rag(config=RagConfig(give_up_failures=limit))
                self.queue_a_then_b(40)
                self.sweep()
                (mine,) = [row.job.job_id for row in self.every_job() if row.partition == "A"]
                self.batch.complete(mine)
                self.vectors.fail_next = 1000
                self.poll()
                self.assertEqual(self.vectors.fail_next, 1000 - limit)
                self.assertEqual({row.attempts for row in self.every_row()}, {0})


class KeysStayWithTheirVendorTest(PipelineCase):
    def test_a_partition_that_changed_vendor_does_not_show_its_new_key_to_the_old_one(self):
        other = dataclasses.replace(SMALL, id="other/one", vendor="other", name="one")
        for known in (True, False):
            with self.subTest(vendor_known=known):
                self.rag.registry.add(other)
                if known:
                    self.rag.vendors["other"] = type(self.vendor)(batch=None)
                self.ingest("n1", "alpha")
                self.sweep()
                self.targets["A"] = EmbedTarget(other.id, "key-of-other")
                self.clock.advance(LATE)
                self.poll()
                self.assertEqual(self.batch.keys_seen, {"key-a", None})
                self.assertEqual(self.job_ids(), [])
                self.assertEqual((self.batch.discarded, self.ended_ids()), ([], ["job-1"]))
                self.setUp()

    def test_a_job_of_another_vendors_model_of_the_same_name_is_given_back(self):
        self.rag.registry.add(dataclasses.replace(SMALL, id="other/small", vendor="other"))
        self.rag.vendors["other"] = type(self.vendor)(batch=type(self.batch)(clock=self.clock))
        self.ingest("n1", "alpha")
        self.sweep()
        self.rag.jobs.put(JobRow("A", dataclasses.replace(self.batch.submitted[0], model="small"), PHASE_SUBMITTED))
        self.targets["A"] = EmbedTarget("other/small", "key-of-other")
        polled = self.poll()
        self.assertEqual((polled.failed, polled.errors, polled.released), (1, 0, 1))
        self.assertEqual(self.batch.keys_seen, {"key-a", None})

    def test_nor_does_the_deletion_of_a_partition(self):
        self.rag.registry.add(dataclasses.replace(SMALL, id="other/one", vendor="other", name="one"))
        self.ingest("n1", "alpha")
        self.sweep()
        report = self.rag.delete_partition("A", target=EmbedTarget("other/one", "key-of-other"), now=self.clock())
        self.assertEqual(report.undiscarded, 1)
        self.assertEqual(self.batch.keys_seen, {"key-a", None})


class TokensTest(PipelineCase):
    def counted(self):
        return self.sink.total(metrics.EMBED_TOKENS, vendor="hash", model="small")

    def test_a_batch_jobs_tokens_are_counted_once_and_a_fallbacks_are_not(self):
        self.ingest("n1", "alpha beta\n\ngamma")
        self.sweep()
        self.batch.complete("job-1")
        self.vectors.fail_next = 1
        self.poll()
        self.assertEqual(self.counted(), 0)
        self.clock.advance(POLL)
        self.poll()
        self.assertEqual(self.counted(), 3)
        self.vendor.batch = None
        self.ingest("n2", "delta")
        self.assertEqual(self.sweep().stored, 1)
        self.assertEqual(self.counted(), 3)

    def test_an_unknown_token_count_is_passed_on_as_unknown(self):
        working = self.vendor.embed
        self.vendor.embed = lambda texts, **kw: dataclasses.replace(working(texts, **kw), tokens=None)
        self.ingest("n1", "alpha", mode=MODE_SYNC)
        real = self.batch.results
        self.batch.results = lambda job, key: (dataclasses.replace(r, tokens=None) for r in real(job, key=key))
        self.ingest("n2", "beta")
        self.sweep()
        self.batch.complete("job-1")
        self.poll()
        self.assertEqual(self.usage, [("A", SMALL.id, None, 1, "document")] * 2)
        self.assertEqual(self.counted(), 0)


class _Contextual:
    contextual = True


class ContextualBatchLifecycleTest(_Contextual, BatchLifecycleTest):
    pass


class ContextualSyncModeTest(_Contextual, SyncModeTest):
    pass


class ContextualSupersessionTest(_Contextual, SupersessionTest):
    pass


class ContextualDeletedMidFlightTest(_Contextual, DeletedMidFlightTest):
    pass


class ContextualFailedJobTest(_Contextual, FailedJobTest):
    pass


class ContextualCutoffTest(_Contextual, CutoffTest):
    pass


class ContextualNoTargetTest(_Contextual, NoTargetTest):
    pass


class ContextualNoBatchEndpointTest(_Contextual, NoBatchEndpointTest):
    pass


class ContextualLimitsTest(_Contextual, LimitsTest):
    pass


class ContextualPartitionsTest(_Contextual, PartitionsTest):
    pass


class ContextualPartialResultsTest(_Contextual, PartialResultsTest):
    pass


class ContextualEmbedPendingTest(_Contextual, EmbedPendingTest):
    pass


class ContextualUsageAndMetricsTest(_Contextual, UsageAndMetricsTest):
    pass


class ContextualSameVectorsTest(_Contextual, SameVectorsTest):
    def test_a_chunk_apart_from_its_document_would_have_another_vector(self):
        self.assertNotEqual(self.expected(), hash_vectors(self.TEXTS, self.specs[0]))


class ContextualResultShapesTest(_Contextual, ResultShapesTest):
    pass


class ContextualEndedEarlyTest(_Contextual, EndedEarlyTest):
    pass


class ContextualReleaseCodesTest(_Contextual, ReleaseCodesTest):
    pass


class ContextualDiscardTest(_Contextual, DiscardTest):
    pass


if __name__ == "__main__":
    unittest.main()
