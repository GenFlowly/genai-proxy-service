"""Batch jobs of a customer who has changed vendor or account while they ran:
each is deleted with a key of the account that has it, no key is shown to
another vendor, and a job nobody has a key for is told from one that is still
being stopped."""
import logging
import unittest
from unittest import mock

from conformance.fake_batch_vendor import FakeOpenAIBatches, FakeVoyageBatches
from pipeline_case import HOUR, SMALL, Killed, PipelineCase, kill, once_a_job_becomes

from encoding_library.adapters.memory import HashVendor
from encoding_library.adapters.openai_batch import OpenAIBatch
from encoding_library.adapters.voyage_batch import VoyageBatch
from encoding_library.core import metrics
from encoding_library.core.config import MODE_BATCH
from encoding_library.core.embed.protocol import EmbeddingError
from encoding_library.core.net.transport import HttpResponse
from encoding_library.core.pipeline.batch import REFUSED_SECONDS, SUBMIT_SECONDS
from encoding_library.core.pipeline.ingest import DeleteReport
from encoding_library.core.pipeline.stores import PHASE_SUBMITTED
from encoding_library.core.registry import ModelSpec
from encoding_library.core.types import EmbedTarget

VOYAGE = ModelSpec("voyage/voyage-4-large", "voyage", "voyage-4-large", SMALL.dims, 8000, batch_capable=True)
OPENAI = ModelSpec("openai/text-embedding-3-large", "openai", "text-embedding-3-large", SMALL.dims, 8000, batch_capable=True)
OLD = EmbedTarget(VOYAGE.id, "pa-old")
NEW = EmbedTarget(OPENAI.id, "sk-new")
OTHER_ACCOUNT = EmbedTarget(VOYAGE.id, "pa-other")
REVOKED = EmbedTarget(VOYAGE.id, "pa-revoked")
UNSURE = DeleteReport(jobs=1, undiscarded=1)
HOPELESS = DeleteReport(jobs=1, undiscarded=1, no_key=1)


class Accounts:
    """A vendor's server with an account for each key, which has its own files and batches."""
    injects_key = False

    def __init__(self, server_class, *keys):
        self.of = {key: server_class(dims=SMALL.dims, key=key, account=f"{n}-") for n, key in enumerate(keys)}
        self.keys_seen: list[str] = []
        self.answer = None

    def request(self, vendor, method, path, **kwargs):
        key = kwargs["headers"]["Authorization"].removeprefix("Bearer ")
        self.keys_seen.append(key)
        if self.answer is not None:
            return self.answer
        if key not in self.of:
            return HttpResponse(401, b"{}", {})
        return self.of[key].request(vendor, method, path, **kwargs)

    @property
    def files(self):
        return {(key, name) for key, server in self.of.items() for name in server.files}


class VendorChangeTest(PipelineCase):
    def setUp(self):
        super().setUp()
        self.voyage = Accounts(FakeVoyageBatches, OLD.key, OTHER_ACCOUNT.key)
        self.openai = Accounts(FakeOpenAIBatches, NEW.key)
        for spec, accounts, batch in ((VOYAGE, self.voyage, VoyageBatch), (OPENAI, self.openai, OpenAIBatch)):
            vendor = HashVendor(batch=batch(accounts, clock=self.clock, backoff=0))
            vendor.name = spec.vendor
            self.rag.vendors[spec.vendor] = vendor
            self.rag.registry.add(spec)
        self.change_to(OLD)

    def change_to(self, target):
        self.targets["A"] = target

    def flying(self, key="n1"):
        self.ingest(key, f"the text of {key}", mode=MODE_BATCH)
        self.assertEqual(self.sweep().submitted, 1)

    def settle(self):
        for accounts in (self.voyage, self.openai):
            for server in accounts.of.values():
                for job_id in server.batches:
                    server.settle(job_id)

    def end(self, *targets, **kwargs):
        return self.rag.end_jobs("A", targets=targets, now=self.clock(), **kwargs)

    def deleted(self, *targets):
        """The partition's deletion, with every batch stopped by its vendor since."""
        self.rag.delete_partition("A", targets=targets, now=self.clock())
        self.settle()

    def test_a_job_of_the_vendor_before_is_deleted_with_its_own_key(self):
        self.flying()
        self.change_to(NEW)
        first = self.rag.delete_partition("A", target=NEW, now=self.clock())
        self.assertEqual(first, DeleteReport(text=1, pending=1, jobs=1, undiscarded=1, no_key=1))
        self.assertEqual((self.voyage.keys_seen[2:], self.openai.keys_seen), ([], []))
        # The vendor is still stopping it: that is a matter of time.
        self.assertEqual(self.end(OLD, target=NEW), DeleteReport(jobs=1, undiscarded=1))
        self.settle()
        self.assertEqual(self.end(OLD, target=NEW), DeleteReport(jobs=1))
        self.assertEqual((self.every_job(), self.voyage.files), ([], set()))
        self.assertEqual((set(self.voyage.keys_seen), set(self.openai.keys_seen)), ({OLD.key}, set()))

    def test_jobs_at_several_vendors_are_ended_in_one_call(self):
        for order in ((OLD, NEW), (NEW, OLD)):
            with self.subTest(order=[target.model_id for target in order]):
                self.setUp()
                self.flying("n1")
                self.change_to(NEW)
                self.flying("n2")
                report = self.rag.delete_partition("A", targets=order, now=self.clock())
                self.assertEqual((report.jobs, report.undiscarded, report.no_key), (2, 2, 0))
                self.settle()
                self.assertEqual(self.end(*order), DeleteReport(jobs=2))
                self.assertEqual((self.voyage.files, self.openai.files, self.every_job()), (set(), set(), []))
                self.assertEqual((set(self.voyage.keys_seen), set(self.openai.keys_seen)), ({OLD.key}, {NEW.key}))

    def test_two_accounts_at_one_vendor(self):
        for order in ((OTHER_ACCOUNT, OLD), (OLD, OTHER_ACCOUNT), (REVOKED, OTHER_ACCOUNT, OLD)):
            with self.subTest(order=[target.key for target in order]):
                self.setUp()
                self.flying("n1")
                self.change_to(OTHER_ACCOUNT)
                self.flying("n2")
                report = self.rag.delete_partition("A", targets=order, now=self.clock())
                self.assertEqual((report.undiscarded, report.no_key), (2, 0))
                self.settle()
                self.assertEqual(self.end(*order), DeleteReport(jobs=2))
                self.assertEqual((self.voyage.files, self.every_job()), (set(), []))

    def test_a_job_no_given_key_can_delete_has_a_code_of_its_own(self):
        for targets in ((), (NEW,), (OTHER_ACCOUNT,), (REVOKED,), (NEW, REVOKED, OTHER_ACCOUNT)):
            with self.subTest(targets=[target.key for target in targets]):
                self.setUp()
                self.flying()
                self.deleted(*targets)
                self.clock.advance(REFUSED_SECONDS)
                with self.assertLogs("encoding_library.core.pipeline.batch", logging.WARNING) as logged:
                    self.assertEqual(self.end(*targets), HOPELESS)
                said = " ".join(logged.output)
                self.assertIn("jobs=1", said)
                for private in ("pa-", "sk-", "n1"):
                    self.assertNotIn(private, said)
                self.assertGreater(self.sink.total(metrics.ADAPTER_ERRORS, operation="discard", code="key_missing"), 0)
                # It is not forgotten: with the key it is still deleted.
                self.deleted(OLD)
                self.assertEqual((self.end(OLD), self.voyage.files), (DeleteReport(jobs=1), set()))

    def test_a_refusal_counts_when_it_has_lasted(self):
        """The account that has the job may be told, for a moment, that it has not."""
        for status in (401, 403, 404):
            with self.subTest(status=status):
                self.setUp()
                self.flying()
                self.voyage.answer = HttpResponse(status, b"{}", {})
                self.deleted(OLD)
                self.clock.advance(REFUSED_SECONDS - 1)
                self.assertEqual(self.end(OLD), UNSURE)
                self.clock.advance(1)
                self.assertEqual(self.end(OLD), HOPELESS)
                # What the account says then ends it, and the next refusal is a first one.
                self.voyage.answer = None
                self.assertEqual(self.end(OLD), UNSURE)
                self.voyage.answer = HttpResponse(status, b"{}", {})
                self.assertEqual(self.end(OLD), UNSURE)
                self.clock.advance(REFUSED_SECONDS)
                self.voyage.answer = HttpResponse(500, b"{}", {})
                self.assertEqual(self.end(OLD), UNSURE)
                self.voyage.answer = HttpResponse(status, b"{}", {})
                self.assertEqual(self.end(OLD), UNSURE)
                self.voyage.answer = None
                self.settle()
                self.end(OLD)
                self.assertEqual((self.voyage.files, self.every_job()), (set(), []))

    def test_every_key_is_refused_for_itself(self):
        self.flying()
        self.deleted(REVOKED)
        self.clock.advance(REFUSED_SECONDS)
        self.assertEqual(self.end(REVOKED, OTHER_ACCOUNT), UNSURE)
        self.assertEqual(self.end(REVOKED), HOPELESS)
        self.clock.advance(REFUSED_SECONDS)
        self.assertEqual(self.end(REVOKED, OTHER_ACCOUNT), HOPELESS)

    def test_what_is_kept_of_a_refused_key_does_not_name_it(self):
        self.flying()
        self.deleted(REVOKED, OTHER_ACCOUNT)
        (row,) = self.every_job()
        self.assertEqual(len(row.refused), 2)
        for private in (REVOKED.key, OTHER_ACCOUNT.key):
            self.assertNotIn(private, repr(row))

    def test_a_model_the_registry_does_not_have_now_gives_the_key(self):
        """The registry may be read anew, or the customer have a model that this release does not know."""
        for model in (VOYAGE.id, "voyage/one-of-tomorrow"):
            with self.subTest(model=model):
                self.setUp()
                self.flying()
                self.rag.registry = type(self.rag.registry)([OPENAI])
                target = EmbedTarget(model, OLD.key)
                self.deleted(NEW, target)
                self.assertEqual(self.end(NEW, target), DeleteReport(jobs=1))
                self.assertEqual((self.voyage.files, self.every_job()), (set(), []))

    def test_without_an_adapter_for_the_vendor_nothing_is_certain(self):
        self.flying()
        adapter = self.rag.vendors.pop("voyage")
        for targets in ((), (OLD,), (NEW,)):
            self.rag.delete_partition("A", targets=targets, now=self.clock())
            self.clock.advance(2 * REFUSED_SECONDS)
            self.assertEqual(self.end(*targets), UNSURE)
        self.rag.vendors["voyage"] = adapter
        self.end(OLD)
        self.settle()
        self.assertEqual((self.end(OLD), self.voyage.files), (DeleteReport(jobs=1), set()))

    def test_a_job_that_is_being_sent_while_its_key_is_replaced(self):
        """Its batch is in no list yet; the process that sends it deletes it, or a later call does."""
        for targets in ((), (NEW,), (REVOKED,), (OTHER_ACCOUNT,), (OLD,)):
            for dies in (False, True):
                with self.subTest(targets=[target.key for target in targets], dies=dies):
                    self.setUp()
                    self.ingest("n1", "the text of n1", mode=MODE_BATCH)
                    batch, reports = self.rag.vendors["voyage"].batch, []
                    submit = batch.submit

                    def replaced(*args, **kwargs):
                        reports.append(self.rag.delete_partition("A", targets=targets, now=self.clock()))
                        self.clock.advance(SUBMIT_SECONDS)
                        reports.append(self.end(*targets))
                        sent = submit(*args, **kwargs)
                        if dies:
                            raise Killed()
                        return sent

                    batch.submit = replaced
                    if dies:
                        with self.assertRaises(Killed):
                            self.sweep()
                    else:
                        self.sweep()
                    self.assertEqual([(r.jobs, r.undiscarded, r.no_key) for r in reports], [(1, 1, 0), (1, 1, 0)])
                    self.settle()
                    self.clock.advance(HOUR)
                    self.end(OLD)
                    self.settle()
                    self.end(OLD)
                    self.assertEqual((self.voyage.files, self.every_job()), (set(), []))

    def test_a_vendor_that_is_away_is_asked_again(self):
        self.flying()
        self.deleted(OTHER_ACCOUNT)
        for answer in (HttpResponse(500, b"{}", {}), HttpResponse(429, b"{}", {})):
            self.voyage.answer = answer
            for targets in ((OLD,), (OTHER_ACCOUNT, OLD), (REVOKED,)):
                self.assertEqual(self.end(*targets), DeleteReport(jobs=1, undiscarded=1))
        self.voyage.answer = None
        self.end(OLD)
        self.settle()
        self.assertEqual(self.end(OLD), DeleteReport(jobs=1))

    def test_a_submit_without_an_answer(self):
        """Nothing here holds the batch's id: only the account it went to can say that it is gone."""
        self.ingest("n1", "the text of n1", mode=MODE_BATCH)
        once_a_job_becomes(PHASE_SUBMITTED, self.rag.jobs, kill)
        with self.assertRaises(Killed):
            self.sweep()
        self.rag.delete_partition("A", now=self.clock())
        self.clock.advance(2 * HOUR)
        self.assertEqual(self.end(NEW), HOPELESS)
        for target in (OTHER_ACCOUNT, REVOKED):
            self.assertEqual(self.end(target), UNSURE)
            self.clock.advance(REFUSED_SECONDS)
            self.assertEqual(self.end(target), HOPELESS)
        self.voyage.of[OLD.key].page = 0
        self.assertEqual(self.end(OTHER_ACCOUNT, OLD), DeleteReport(jobs=1, undiscarded=1))
        self.voyage.of[OLD.key].page = 20
        self.end(OTHER_ACCOUNT, OLD)
        self.settle()
        self.assertEqual(self.end(OTHER_ACCOUNT, OLD), DeleteReport(jobs=1))
        self.assertEqual(self.voyage.files, set())

    def test_a_failure_with_one_key_does_not_end_the_search_for_the_right_one(self):
        self.flying()
        self.deleted()
        batch = self.rag.vendors["voyage"].batch
        cancelled, discard, cancel = [], batch.discard, batch.cancel

        def failing(job, *, key):
            if key == OTHER_ACCOUNT.key:
                raise RuntimeError("a bug")
            return discard(job, key=key)

        batch.discard = failing
        batch.cancel = lambda job, *, key: cancel(job, key=key) or cancelled.append(key)
        self.flying("n2")
        self.end(OTHER_ACCOUNT, OLD)
        self.settle()
        self.rag.delete_partition("A", targets=(OTHER_ACCOUNT, OLD), now=self.clock())
        self.settle()
        self.assertEqual(self.end(OTHER_ACCOUNT, OLD), DeleteReport(jobs=1))
        self.assertEqual((self.every_job(), cancelled), ([], [OLD.key]))

    def test_another_customers_jobs_stay(self):
        self.targets["B"] = OLD
        self.ingest("n1", "the text of B", mode=MODE_BATCH, partition="B")
        self.sweep()
        self.flying()
        self.deleted(OLD, NEW)
        self.end(OLD, NEW)
        self.assertEqual([row.partition for row in self.every_job()], ["B"])
        self.assertEqual(len(self.voyage.files), 1)

    def poll_with(self, *former):
        return self.rag.poll(targets=self.target_of, former_targets=lambda partition: former, now=self.clock())

    def test_a_poll_ends_the_job_of_the_vendor_before_with_its_key(self):
        """The customer has deleted nothing: they only embed with another vendor now."""
        for moment in ("running", "finished", "ended by a poll without the key"):
            with self.subTest(job=moment):
                self.setUp()
                embedded_with, embed = set(), HashVendor.embed

                def recorded(vendor, texts, *, key, **kwargs):
                    embedded_with.add((vendor.name, key))
                    return embed(vendor, texts, key=key, **kwargs)

                self.flying()
                self.change_to(NEW)
                if moment == "finished":
                    (sent,) = self.voyage.of[OLD.key].batches
                    self.voyage.of[OLD.key].finish(sent)
                if moment.startswith("ended"):
                    self.assertEqual(self.poll().undiscarded, 1)
                # Late enough for the poll to embed the item itself.
                self.clock.advance(13 * HOUR)
                with mock.patch.object(HashVendor, "embed", recorded):
                    self.poll_with(OLD)
                    self.settle()
                    self.clock.advance(HOUR)
                    self.poll_with(OLD)
                self.assertEqual((self.voyage.files, self.every_job()), (set(), []))
                self.assertEqual((embedded_with, self.queue()), ({("openai", NEW.key)}, {}))
                self.assertEqual((self.vector_count(spec=VOYAGE), self.vector_count(spec=OPENAI)), (0, 1))
                self.assertEqual((set(self.voyage.keys_seen), self.openai.keys_seen), ({OLD.key}, []))

    def test_a_poll_ends_the_job_of_the_account_before_with_its_key(self):
        self.flying()
        self.change_to(OTHER_ACCOUNT)
        self.assertEqual(self.poll_with(OLD).failed, 1)
        self.settle()
        self.clock.advance(HOUR)
        self.assertEqual((self.poll_with(OLD).undiscarded, self.voyage.files, self.every_job()), (0, set(), []))

    def test_without_the_former_keys_the_job_stays_on_the_list(self):
        def unreadable(partition):
            raise OSError("closed")

        for former in (None, unreadable, lambda partition: (), lambda partition: None, lambda partition: [None, NEW]):
            self.setUp()
            self.flying()
            self.change_to(NEW)
            polled = self.rag.poll(targets=self.target_of, former_targets=former, now=self.clock())
            self.assertEqual((polled.undiscarded, polled.released, len(self.every_job())), (1, 1, 1))
            self.assertEqual(self.errors("target", "OSError"), former is unreadable)

    def test_former_keys_are_asked_for_once_and_only_when_a_job_ends(self):
        asked = []

        def former(partition):
            asked.append(partition)
            return [OLD]

        for n in range(3):
            self.flying(f"n{n}")
        self.rag.poll(targets=self.target_of, former_targets=former, now=self.clock())
        self.assertEqual(asked, [])
        self.change_to(NEW)
        self.rag.poll(targets=self.target_of, former_targets=former, now=self.clock())
        self.assertEqual(asked, ["A"])

    def errors(self, operation, code):
        return self.sink.total(metrics.ADAPTER_ERRORS, adapter="pipeline", operation=operation, code=code)

    def test_a_model_the_registry_does_not_have_says_nothing_of_the_others(self):
        self.flying()
        self.deleted(EmbedTarget("gone/model", "k"), OLD)
        self.assertEqual(self.end(EmbedTarget("gone/model", "k"), OLD), DeleteReport(jobs=1))

    def test_a_vendor_that_cannot_tell_who_has_a_job_is_asked_again(self):
        self.flying()
        self.deleted()
        batch = self.rag.vendors["voyage"].batch
        for error in (EmbeddingError("bad_response"), RuntimeError("a bug")):
            batch.status = lambda job, *, key: (_ for _ in ()).throw(error)
            self.assertEqual(self.end(OTHER_ACCOUNT), DeleteReport(jobs=1, undiscarded=1))


if __name__ == "__main__":
    unittest.main()
