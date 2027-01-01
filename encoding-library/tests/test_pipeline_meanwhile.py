"""What changes while an item's vectors are made: its text or its cutting, under
the version it has, and the customer's model. The vectors that stay are always
the ones of what the text index holds, and of the model the customer has."""
import itertools
import unittest
from unittest import mock

from pipeline_case import HOUR, KIND, LARGE, LATE, POLL, SMALL, ScheduleCase, once

from encoding_library.adapters.memory import hash_vectors
from encoding_library.core.config import MODE_BATCH, MODE_SYNC
from encoding_library.core.embed.protocol import BatchLimits, Limits
from encoding_library.core.pipeline.ids import made_from
from encoding_library.core.pipeline.ingest import OlderUnknown
from encoding_library.core.types import Doc, EmbedTarget

TEXT = "alpha beta\n\ngamma delta"


def another_text(case):
    return "epsilon zeta\n\neta theta"


def a_chunk_more(case):
    return "alpha beta\n\ngamma delta\n\niota kappa"


def a_chunk_less(case):
    return "alpha beta"


def another_cutting(case):
    cut = case.rag._chunker
    case.rag._chunker = lambda text, params: cut(text.replace(" ", "\n\n"), params)
    return TEXT


CHANGES = (another_text, a_chunk_more, a_chunk_less, another_cutting)


class MeanwhileCase(ScheduleCase):
    def afresh(self):
        self.doCleanups()
        self.setUp()

    def assert_embedded(self, *keys, spec=SMALL):
        """Each item has the vectors its present text gives, no other ones, and nothing waits."""
        spec, chunks = self.rag.spec(spec.id), {key: self.rag.text.chunks("A", KIND, key) for key in keys}
        for key, held in chunks.items():
            for chunk, vector in zip(held, hash_vectors([one.text for one in held], spec, [len(held)])):
                (hit,) = [hit for hit in self.vectors.search("A", spec, vector, top_k=100) if hit.ref == chunk.ref]
                self.assertAlmostEqual(hit.cosine, 1.0)
            self.assertTrue(self.vectors.holds("A", spec, KIND, key, made_from(spec, held), len(held)))
        self.assertEqual((self.vectors.count("A", spec), self.queue()), (sum(map(len, chunks.values())), {}))

    # Three ways to an item's vectors, up to the call that makes or stores them.
    def in_the_save(self, key="n1"):
        return lambda: self.ingest(key, TEXT, mode=MODE_SYNC)

    def by_the_worker(self, key="n1"):
        self.ingest(key, TEXT, mode=MODE_BATCH)
        return lambda: self.embed_pending(mode=MODE_BATCH)

    def by_a_job(self, key="n1"):
        self.ingest(key, TEXT, mode=MODE_BATCH)
        self.sweep()
        self.batch.complete(self.batch.submitted[-1].job_id)
        return self.poll

    def moments(self):
        """(way, moment): while the vendor is asked, right before the vectors are written, and right after."""
        written = ((self.vectors, "upsert", True), (self.vectors, "upsert", False), (self.rag.pending, "settle", True))
        for way in ("in_the_save", "by_the_worker", "by_a_job"):
            for moment in ((self.vendor, "embed", False), *written) if way != "by_a_job" else written:
                yield way, moment[1:]

    def owner(self, name):
        return {"embed": self.vendor, "upsert": self.vectors, "settle": self.rag.pending}[name]


class ChangedTextCases:
    def test_a_job_answers_only_for_the_text_it_was_sent(self):
        for change, mode in itertools.product(CHANGES, (MODE_SYNC, MODE_BATCH)):
            with self.subTest(change=change.__name__, mode=mode):
                self.afresh()
                self.ingest("n1", TEXT, mode=MODE_BATCH)
                self.ingest("n2", TEXT, mode=MODE_BATCH)
                self.assertEqual(self.sweep().submitted, 2)
                text = change(self)
                self.assertTrue(self.ingest("n1", text, mode=mode).queued)
                self.batch.complete("job-1")
                polled = self.poll()
                self.assertEqual((polled.stored, polled.released), (1, 1))
                self.assertEqual({row[3] for row in self.vectors.written}, {"n2"})
                self.assertFalse(self.ingest("n1", text, mode=mode).unchanged)
                self.run_for(3)
                self.assert_embedded("n1", "n2")
                self.assertTrue(self.ingest("n1", text, mode=mode).unchanged)
                self.assertEqual(len(self.paid), 2)

    def test_a_text_that_changes_under_its_version_wins(self):
        for change, mode in itertools.product(CHANGES, (MODE_SYNC, MODE_BATCH)):
            for way, (name, before) in list(self.moments()):
                with self.subTest(change=change.__name__, mode=mode, way=way, moment=name, before=before):
                    self.afresh()
                    run, saved = getattr(self, way)(), []

                    def act():
                        text = change(self)
                        saved.append((text, self.ingest("n1", text, mode=mode)))

                    once(self.owner(name), name, act, before=before)
                    run()
                    (text, report), = saved
                    self.assertTrue(report.queued)
                    self.assertEqual([row.version for row in self.every_row()], [1])
                    # It is tried at once: the first try ended for no reason of the item's.
                    for one in (MODE_SYNC, MODE_BATCH):
                        self.embed_pending(mode=one)
                    self.assert_embedded("n1")
                    self.assertTrue(self.ingest("n1", text, mode=mode).unchanged)

    def test_a_write_that_comes_over_the_new_vectors_is_made_good(self):
        """Another worker has embedded the new text and closed the row before the first one's write arrives."""
        for way in ("in_the_save", "by_the_worker"):
            with self.subTest(way=way):
                self.afresh()
                run = getattr(self, way)()

                def act():
                    self.ingest("n1", another_text(self), mode=MODE_SYNC)
                    self.clock.advance(POLL)
                    for mode in (MODE_SYNC, MODE_BATCH):
                        self.embed_pending(mode=mode)
                    self.assert_embedded("n1")

                once(self.vectors, "upsert", act)
                run()
                self.assertEqual([row.attempts for row in self.every_row()], [0])
                self.run_for(2)
                self.assert_embedded("n1")

    def test_an_item_whose_text_cannot_be_read_once_more_waits(self):
        """Its row is closed by then, and nobody knows whether a save has counted on it."""
        for way in ("in_the_save", "by_the_worker", "by_a_job"):
            with self.subTest(way=way):
                self.afresh()
                run = getattr(self, way)()

                def fails():
                    raise OSError("the text index is away")

                once(self.rag.pending, "settle", lambda: once(self.rag.text, "chunks", fails), before=False)
                run()
                self.assertEqual([(row.key, row.version) for row in self.every_row()], [("n1", 1)])
                self.run_for(3)
                self.assert_embedded("n1")

    def test_vectors_of_an_old_text_do_not_stay_without_the_permission(self):
        """The customer withdraws it between the two saves: neither a vector nor a row is left."""
        for way, (name, before) in list(self.moments()):
            with self.subTest(way=way, moment=name, before=before):
                self.afresh()
                run = getattr(self, way)()

                def act():
                    self.ingest("n1", another_text(self), mode=MODE_BATCH)
                    self.rag.may_embed = lambda partition, kind: False
                    self.rag.delete_vectors("A", KIND)

                once(self.owner(name), name, act, before=before)
                run()
                self.run_for(1)
                self.assertEqual((self.vector_count(), self.queue()), (0, {}))


class ChangedTextTest(ChangedTextCases, MeanwhileCase):
    pass


class ContextualChangedTextTest(ChangedTextCases, MeanwhileCase):
    contextual = True


class NewModelTest(MeanwhileCase):
    """The host changes the model, then calls `queue_missing`, once."""

    def change(self):
        self.targets["A"] = EmbedTarget(LARGE.id, "key-a")
        self.rag.queue_missing("A", KIND, self.targets["A"], now=self.clock())

    def in_the_save(self, key="n1"):
        return lambda: self.rag.ingest(Doc("A", KIND, key, TEXT, 1), target=EmbedTarget(SMALL.id, "key-a"), mode=MODE_SYNC,
                                       targets=self.target_of, now=self.clock())

    def test_the_items_wait_for_the_new_one(self):
        for way, (name, before) in list(self.moments()):
            with self.subTest(way=way, moment=name, before=before):
                self.afresh()
                run = getattr(self, way)()
                once(self.owner(name), name, self.change, before=before)
                report = run()
                self.assertTrue(way != "in_the_save" or report.queued and not report.embedded)
                self.assertEqual([row.attempts for row in self.every_row()], [0])
                self.run_for(2)
                self.assert_embedded("n1", spec=LARGE)
                self.assertEqual(self.times_paid("alpha beta"), 2)

    def test_without_the_customers_yes_older_items_are_not_bought_again(self):
        def undecided():
            self.targets["A"] = EmbedTarget(LARGE.id, "key-a", older_stay=True)
            self.assertTrue(self.rag.queue_missing("A", KIND, self.targets["A"], now=self.clock()).not_allowed)

        for way in ("in_the_save", "by_the_worker", "by_a_job"):
            with self.subTest(way=way):
                self.afresh()
                run = getattr(self, way)()
                once(self.vectors, "upsert", undecided, before=False)
                run()
                self.run_for(2)
                self.assert_embedded("n1", spec=SMALL)
                self.assertEqual(self.times_paid("alpha beta"), 1)

                self.rag.ingest(Doc("A", KIND, "n2", another_text(self), 1), target=self.targets["A"], mode=MODE_SYNC,
                                targets=self.target_of, now=self.clock())
                self.assertEqual(self.times_paid("epsilon zeta"), 1, "a save is embedded as always")

                self.change()
                self.run_for(2)
                self.assert_embedded("n1", "n2", spec=LARGE)

    def look_at(self, key, text=TEXT, version=1):
        return self.rag.ingest(Doc("A", KIND, key, text, version), target=self.targets["A"], mode=MODE_SYNC, targets=self.target_of,
                               looked_at=True, now=self.clock())

    def test_an_item_the_host_only_looks_at_keeps_its_older_vectors_until_the_customer_says_yes(self):
        self.ingest("n1", TEXT, mode=MODE_SYNC)
        self.targets["A"] = EmbedTarget(LARGE.id, "key-a", older_stay=True)
        self.assertTrue(self.look_at("n1").older)
        self.assertEqual((self.times_paid("alpha beta"), self.queue()), (1, {}))
        self.assert_embedded("n1", spec=SMALL)

        self.assertTrue(self.look_at("n2", another_text(self)).embedded, "one without any vectors gets them")
        self.assertTrue(self.look_at("n2", another_text(self)).unchanged)

        with mock.patch.object(self.vectors, "models", side_effect=ConnectionError), self.assertRaises(OlderUnknown):
            self.look_at("n1")
        self.assertEqual((self.times_paid("alpha beta"), self.queue()), (1, {}), "nothing is bought on a guess")
        self.targets["A"] = EmbedTarget("nobody/knows", "key-a", older_stay=True)
        self.assertTrue(self.look_at("n1").older)

        self.targets["A"] = EmbedTarget(LARGE.id, "key-a")
        self.assertTrue(self.look_at("n1").embedded)

    def test_an_older_text_of_an_item_is_not_what_it_keeps(self):
        self.ingest("n1", TEXT, mode=MODE_SYNC)
        self.targets["A"] = EmbedTarget(LARGE.id, "key-a", older_stay=True)
        # Its second version was saved, and that save never came.
        self.assertTrue(self.look_at("n1", another_text(self), 2).embedded)
        self.assertEqual(self.times_paid("epsilon zeta"), 1)

        self.targets["A"] = EmbedTarget(SMALL.id, "key-a")
        self.ingest("n3", TEXT, mode=MODE_SYNC)
        self.targets["A"] = EmbedTarget(LARGE.id, "key-a", older_stay=True)
        with mock.patch.object(self.vectors, "versions", lambda partition, spec, kind, keys:
                               {key: None for key in keys} if spec.id == SMALL.id else {}):
            self.assertTrue(self.look_at("n3", another_text(self), 2).older, "a store that records no version")

    def test_an_item_only_the_listing_names_keeps_its_vectors(self):
        self.targets["A"] = EmbedTarget(LARGE.id, "key-a", older_stay=True)
        listed = []

        def keys(partition, kind, *, parent=None):
            listed.append((partition, kind, parent))
            return {"n1": None, "n3": None}

        with mock.patch.object(self.vectors, "keys", keys):
            self.assertTrue(self.look_at("n1", version=2).older)
            self.assertEqual((self.times_paid("alpha beta"), self.queue(), listed), (0, {}, [("A", KIND, None)]))
            self.assertTrue(self.look_at("n2", another_text(self)).embedded)
            self.assertTrue(self.look_at("n2", another_text(self)).unchanged)

            self.targets["A"] = EmbedTarget(SMALL.id, "key-a")
            self.ingest("n3", TEXT, mode=MODE_SYNC)
            self.targets["A"] = EmbedTarget(LARGE.id, "key-a", older_stay=True)
            listed.clear()
            self.assertTrue(self.look_at("n3", "iota kappa", 2).embedded, "its vectors of version 1 are the later ones")
            self.assertEqual(listed, [])
        with mock.patch.object(self.vectors, "keys", side_effect=ConnectionError), self.assertRaises(OlderUnknown):
            self.look_at("n4", "lambda mu")
        self.assertEqual((self.times_paid("lambda mu"), self.queue()), (0, {}), "nothing is bought on a guess")
        self.assertTrue(self.look_at("n4", "lambda mu").embedded, "looked at again, it is no older item")

    def test_the_cutoff_and_an_item_no_job_holds_too(self):
        def cutoff():
            self.ingest("n1", TEXT, mode=MODE_BATCH)
            self.clock.advance(LATE)
            return self.poll

        def oversize():
            self.ingest("n1", TEXT, mode=MODE_BATCH)
            self.batch.limits = BatchLimits(max_inputs=1, max_bytes=1_000_000, completion_window_hours=12.0)
            return self.sweep

        for way in (cutoff, oversize):
            with self.subTest(way=way.__name__):
                self.afresh()
                run = way()
                once(self.vectors, "upsert", self.change)
                run()
                self.run_for(LATE / HOUR)
                self.assert_embedded("n1", spec=LARGE)

    def test_nothing_more_is_bought_for_the_old_model(self):
        """The pass ends for this customer, and goes on for the others."""
        self.targets["B"] = EmbedTarget(SMALL.id, "key-b")
        for n in range(4):
            self.ingest(f"n{n}", f"{TEXT} {n}", mode=MODE_BATCH)
            self.ingest(f"b{n}", f"{TEXT} b{n}", mode=MODE_BATCH, partition="B")
            self.clock.advance(1)
        self.vendor.limits = lambda spec: Limits(max_inputs=2)
        upsert = self.vectors.upsert

        def first_of_a(partition, kind, spec, rows):
            if partition == "A" and self.targets["A"].model_id == SMALL.id:
                self.change()
            return upsert(partition, kind, spec, rows)

        self.vectors.upsert = first_of_a
        self.embed_pending(mode=MODE_BATCH)
        self.assertEqual((self.vector_count("A"), self.vector_count("B")), (2, 8))
        self.run_for(2)
        self.assert_embedded(*(f"n{n}" for n in range(4)), spec=LARGE)

    def test_a_jobs_other_results_are_not_stored_for_it(self):
        self.rag.config = self.rag.config.with_overrides(store_rows=2)
        for n in range(4):
            self.ingest(f"n{n}", f"{TEXT} {n}", mode=MODE_BATCH)
        self.sweep()
        self.batch.complete("job-1")
        once(self.vectors, "upsert", self.change)
        self.assertEqual((self.poll().retry, self.vector_count()), (1, 2))
        self.clock.advance(POLL)
        self.assertEqual(self.poll().failed, 1)
        self.run_for(2)
        self.assert_embedded(*(f"n{n}" for n in range(4)), spec=LARGE)
        self.assertEqual(self.batch.discarded[0], "job-1")

    def test_the_host_is_asked_once_more_after_each_write(self):
        asked = []

        def targets(partition):
            asked.append(partition)
            return self.targets.get(partition)

        for n in range(3):
            self.ingest(f"n{n}", TEXT, mode=MODE_BATCH)
        self.assertEqual(self.rag.embed_pending(targets=targets, mode=MODE_BATCH, now=self.clock()).items, 3)
        self.assertEqual(asked, ["A", "A"])
        self.assert_embedded("n0", "n1", "n2")
        self.rag.embed_pending(targets=targets, mode=MODE_BATCH, now=self.clock())
        self.assertEqual(asked, ["A", "A"])

    def test_answers_that_fail_buy_nothing_again(self):
        """Every second lookup fails, for hours; each item is paid for once, and is finished."""
        asked = itertools.count()

        def flaky(partition):
            if next(asked) % 2:
                raise OSError("closed")
            return self.targets.get(partition)

        for way in ("embed_pending", "job"):
            with self.subTest(way=way):
                self.afresh()
                texts = [f"alpha {way} {n}" for n in range(6)]
                for n, text in enumerate(texts):
                    self.ingest(f"n{n}", text, mode=MODE_BATCH)
                self.vendor.limits = lambda spec: Limits(max_inputs=2)
                self.target_of = flaky
                for _ in range(36):
                    if way == "job":
                        self.sweep()
                        for job_id in self.job_ids():
                            self.batch.complete(job_id)
                        self.poll()
                    else:
                        self.embed_pending(mode=MODE_BATCH)
                    self.clock.advance(HOUR / 6)
                del self.target_of
                self.assert_embedded(*(f"n{n}" for n in range(6)))
                self.assertEqual([self.times_paid(text) for text in texts], [1] * 6)
                self.assertEqual(len(self.batch.submitted), 1 if way == "job" else 0)

    def test_only_another_model_makes_an_item_wait(self):
        def away(partition):
            raise OSError("closed")

        for second, waits in ((away, 0), (lambda partition: None, 0), (lambda partition: EmbedTarget("gone/model", "k"), 1),
                              (lambda partition: EmbedTarget(SMALL.id, "another key"), 0)):
            for way in ("by_the_worker", "in_the_save"):
                with self.subTest(way=way, waits=waits):
                    self.afresh()
                    answers = [self.target_of, second] if way == "by_the_worker" else [second]
                    self.target_of = lambda partition: answers.pop(0)(partition)
                    getattr(self, way)()()
                    self.assertEqual((len(self.every_row()), self.vector_count()), (waits, 2))
                    del self.target_of
                    self.run_for(2)
                    self.assert_embedded("n1")


if __name__ == "__main__":
    unittest.main()
