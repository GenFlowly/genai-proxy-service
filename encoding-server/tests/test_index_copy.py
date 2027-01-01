"""The copy of the customers' older vectors, as the sweep makes it (services/index_copy.py). What an item needs to be
copied, and what may happen beside it, is encoding-library's test_zilliz_copy."""
import time
from unittest import mock

from tests.index_stack import PLATFORM_HOST, IndexCase, Slow, sealed
from tests.test_index_reindex import ReindexCase

HALF_AN_HOUR = 1800


class CopyCase(IndexCase):
    MODEL, DIMS = "voyage-4-large", 1024

    def setUp(self):
        super().setUp()
        from services import index_customers

        # The other tests of the class leave their customers in the table.
        listed = index_customers.with_own_cluster
        self.mine = []
        self._patch(mock.patch.object(index_customers, "with_own_cluster",
                                      lambda: [found for found in listed() if found[0] in self.mine]))

    def customer(self, **how):
        self.mine.append(super().customer(**how))
        return self.mine[-1]

    def cluster(self, customer, host=None):
        from encoding_library.utils import vector_db

        return vector_db._cached_milvus_client(f"https://{host or self.host_of(customer)}:443", f"token-{customer}")

    def older(self, customer, count=1, *, record=True, cluster=None):
        """Memories whose vectors the pipeline of before has made, and whose words no index has."""
        from conformance import library

        entries = [library.memory(customer, f"MEM#{n:03d}", f"A kettle, the {n}th.") for n in range(count)]
        if record:
            self.store(*entries)
        self.write_older(customer, *((entry, f"A kettle, the {n}th.") for n, entry in enumerate(entries)), cluster=cluster)
        return entries

    def write_older(self, customer, *entries, cluster=None):
        import engine_rows

        for entry, text in entries:
            rows = engine_rows.lambda_rows(entry.kind, entry.key, [(text, [1.0] + [0.0] * (self.DIMS - 1))],
                                           customer_id=customer, title="", client="", created_at="", parent=entry.parent or "")
            engine_rows.lambda_write(cluster if cluster is not None else self.cluster(customer), entry.kind, self.MODEL,
                                     self.DIMS, rows)

    def copied(self, customer) -> list:
        return [key for label, key in self.vectors(customer) if label == "memory of voyage-4"]

    def row(self, customer) -> dict:
        row = self.dynamodb.get_item(TableName="embedding-queue", ConsistentRead=True, Key={
            "pk": {"S": f"copy#{customer}"}, "sk": {"S": "copy"}}).get("Item", {})
        return {name: next(iter(value.values())) for name, value in row.items()}

    def limit(self, items):
        from services import index_copy

        self._patch(mock.patch.object(index_copy, "ITEMS_A_RUN", items))

    def later(self, seconds):
        now = time.time
        self._patch(mock.patch.object(time, "time", lambda: now() + seconds))


class CopyTest(CopyCase):
    def test_each_customers_older_vectors_are_copied_once_and_no_model_is_asked(self):
        ann, ben = self.customer(), self.customer()
        self.older(ann, 3)
        self.older(ben, 2)
        self.assertEqual("done", self.work("sweep")["result"])
        self.assertEqual((3, 2), (len(self.copied(ann)), len(self.copied(ben))))
        self.assertEqual((True, True), (self.row(ann)["done"], self.row(ben)["done"]))
        self.assertEqual(5, self.counted("index_copied_items_total", result="copied"))
        self.assertEqual(2, self.counted("index_copies_total", result="done"))
        self.assertEqual([], self.vendors.accounts[self.key_of(ann)].requests)
        self.assertEqual([], self.words(ann), "older items are not added to the words")

        self.slow = mock.Mock(side_effect=AssertionError("a finished copy opens no cluster"))
        self.work("sweep")
        self.assertEqual(5, self.counted("index_copied_items_total"))

    def test_a_run_copies_so_many_items_and_the_next_one_goes_on_with_whose_turn_it_is(self):
        from encoding_library.adapters import zilliz_copy

        self._patch(mock.patch.object(zilliz_copy, "GROUP_ROWS", 2))
        self.limit(4)
        ann, ben = self.customer(), self.customer()
        for customer in (ann, ben):
            self.older(customer, 6)
        for sizes in ([0, 4], [4, 4], [6, 6]):
            self.work("sweep")
            self.assertEqual(sizes, sorted(map(len, map(self.copied, (ann, ben)))))
        self.assertEqual((True, True), (self.row(ann)["done"], self.row(ben)["done"]))

    def test_a_copy_that_is_killed_every_time_leaves_the_others_their_turn(self):
        from encoding_library.adapters import zilliz_copy
        from services import index_copy

        class Killed(BaseException):
            """The Lambda ran out of its time, or of memory."""

        self._patch(mock.patch.object(zilliz_copy, "GROUP_ROWS", 1))
        self.limit(1)
        first, second = sorted((self.customer(), self.customer()))
        for customer in (first, second):
            self.older(customer, 4)
        self.work("sweep")
        self.work("sweep")
        self.assertEqual((1, 1), (len(self.copied(first)), len(self.copied(second))))

        copy_older = index_copy.copy_older

        def killed_by_the_first(rag, vectors, partition, **how):
            if partition == first:
                raise Killed()
            return copy_older(rag, vectors, partition, **how)

        self._patch(mock.patch.object(index_copy, "copy_older", killed_by_the_first))
        for copied in (2, 3):
            with self.assertRaises(Killed):
                self.work("sweep")
            self.work("sweep")
            self.assertEqual((1, copied), (len(self.copied(first)), len(self.copied(second))))

    def test_a_full_cluster_waits_and_the_status_says_why(self):
        from pymilvus.exceptions import MilvusException

        full, other = self.customer(), self.customer()
        self.older(full)
        self.older(other)
        cluster = self.cluster(full)
        no_room = mock.patch.object(cluster, "create_collection", side_effect=MilvusException(102, "exceeded the limit number of collections"))
        no_room.start()
        self.work("sweep")
        self.assertEqual((0, 1), (len(self.copied(full)), len(self.copied(other))))
        hold, = self.status(full)["holds"]
        self.assertEqual(("VectorStoreFull", 1), (hold["code"], hold["waits"]))
        self.assertEqual([], self.status(other)["holds"])
        self.assertEqual(1, self.counted("index_copies_total", result="held", code="VectorStoreFull"))

        self.work("sweep")
        self.assertEqual(1, self.counted("index_copies_total", result="held"), "not before its time")
        self.later(HALF_AN_HOUR + 1)
        self.work("sweep")
        self.assertEqual("2", self.row(full)["waits"])
        no_room.stop()
        self.later(2 * HALF_AN_HOUR + 1)
        self.work("sweep")
        self.assertEqual((1, []), (len(self.copied(full)), self.status(full)["holds"]))

    def test_a_full_cluster_is_tried_again_within_the_hour_however_often_it_was_full(self):
        from encoding_library.adapters.zilliz_copy import CopyReport
        from services import index_copy, index_rag

        customer = self.customer()
        for code, longest in (("VectorStoreFull", 3600), ("NameTaken", 24 * 3600), ("MilvusException", 24 * 3600)):
            with self.subTest(code=code):
                index_copy._begin(customer, "c")
                self._patch(mock.patch.object(index_copy, "copy_older", return_value=CopyReport({}, done=False, code=code)))
                now = time.time()
                before = index_copy.Stand("c", now, None, False, code, 9, 0.0)
                index_copy._copy(index_rag.index(), customer, "c", before, 1, now + 60)
                self.assertEqual((code, "10"), (self.row(customer)["code"], self.row(customer)["waits"]))
                self.assertAlmostEqual(longest, float(self.row(customer)["until"]) - now, delta=30)

    def test_a_hold_of_the_pipeline_of_the_same_name_is_told_once(self):
        from encoding_library.core.pipeline.stores import Hold
        from services import index_copy, index_rag

        customer = self.customer()
        index_copy._begin(customer, "c")
        index_copy._keep_end(customer, done=False, code="VectorStoreFull", waits=3, until=time.time() + 60)
        index_rag.index().pending.hold(customer, Hold(time.time() + 99, 7, "VectorStoreFull"))
        self.assertEqual([("VectorStoreFull", 7)], [(hold["code"], hold["waits"]) for hold in self.status(customer)["holds"]])

    def test_a_cluster_that_is_away_holds_up_nobody_else(self):
        away, other = self.customer(), self.customer()
        self.older(away)
        self.older(other)
        self.away.add(self.host_of(away))
        self.assertEqual("done", self.work("sweep")["result"])
        self.assertEqual((0, 1), (len(self.copied(away)), len(self.copied(other))))
        self.assertEqual("MilvusException", self.row(away)["code"])
        self.away.clear()
        self.later(HALF_AN_HOUR + 1)
        self.work("sweep")
        self.assertEqual(1, len(self.copied(away)))
        self.assertNotIn("code", self.row(away))

    def test_a_cluster_that_answers_slowly_gets_two_minutes_of_a_run_and_the_next_customer_the_next_run(self):
        from encoding_library.adapters import zilliz_copy

        self._patch(mock.patch.object(zilliz_copy, "GROUP_ROWS", 1))
        first, second = sorted((self.customer(), self.customer()))
        for customer in (first, second):
            self.older(customer, 30)
        clock = self.clock()
        self.slow = lambda client: Slow(client, clock, 9)
        self.work("sweep")
        self.assertGreaterEqual(clock.on, 110)
        self.assertLessEqual(clock.on, 140, "a write that is under way may end after the two minutes")
        self.assertEqual({}, self.row(second))
        self.assertNotIn("code", self.row(first), "the time was over; its cluster has not failed")
        self.assertEqual("0", self.row(first)["until"])

        self.slow = None
        self.limit(1)
        self.work("sweep")
        self.assertEqual(1, len(self.copied(second)))

    def test_only_the_customers_own_cluster_is_copied_from(self):
        customer, assigned = self.customer(), self.customer(cluster="platform")
        self.platform_cluster(customer)
        platform = self.cluster(customer, PLATFORM_HOST)
        for one in (customer, assigned):
            self.older(one, cluster=platform)
        self.work("sweep")
        self.assertEqual(([], []), (self.copied(customer), self.copied(assigned)))
        self.assertEqual({}, self.row(assigned))

    def test_a_new_cluster_is_another_copy(self):
        customer = self.customer()
        self.work("sweep")
        self.assertTrue(self.row(customer)["done"])
        token = f"token-{customer}"
        self.put("CustomerVectorDBConfig", customerId=customer, vendor="ZILLIZ", endpoint=sealed("https://93.184.1.1"), token=sealed(token))
        self.older(customer, cluster=self.cluster(customer, "93.184.1.1"))
        self.work("sweep")
        self.assertEqual(1, len(self.copied(customer)))

    def test_chats_that_may_not_be_indexed_are_asked_about_again_later(self):
        import engine_rows
        from conformance import library

        customer = self.customer(index_chats=False)
        chat = library.exchange(customer, "C-1", "first", "Which kettle?", "The copper one.")
        self.store(chat)
        text = self.source_text(chat)
        engine_rows.lambda_write(self.cluster(customer), "conversation", self.MODEL, self.DIMS, engine_rows.lambda_rows(
            "conversation", "first", [(text, [1.0] + [0.0] * 1023)], customer_id=customer, title="", client="", created_at="",
            parent="C-1"))
        self.work("sweep")
        self.assertFalse(self.row(customer)["done"])
        self.preferences(customer, indexChats=True)
        self.work("sweep")
        self.assertFalse([label for label, _ in self.vectors(customer) if label.startswith("conversation of")])
        self.later(6 * 3600 + 1)
        self.work("sweep")
        self.assertIn(("conversation of voyage-4", "first"), self.vectors(customer))

    def source_text(self, entry) -> str:
        from services import index_rag

        return index_rag.index().records.load(entry.partition, entry.kind, entry.key, parent=entry.parent).text

    def test_a_table_that_fails_ends_the_copies_and_not_the_sweep(self):
        customer = self.customer()
        self.older(customer)
        scan = self.breaks("Scan", "CustomerVectorDBConfig")
        self.assertEqual("done", self.work("sweep")["result"])
        self.assertEqual(1, self.counted("index_copy_failed_total", code="InternalServerError"))
        del self.broken[scan]
        self.work("sweep")
        self.assertEqual(1, len(self.copied(customer)))

    def test_a_run_without_time_copies_nothing(self):
        customer = self.customer()
        self.older(customer)
        self.work("sweep", seconds=100)
        self.assertEqual(([], {}), (self.copied(customer), self.row(customer)))
        self.work("sweep")
        self.assertEqual(1, len(self.copied(customer)))


class DeletedTest(CopyCase):
    def test_what_is_deleted_does_not_come_back_by_the_copy(self):
        customer = self.customer()
        entries = self.older(customer, 3)
        self.forget(entries[0])
        self.assertEqual([], self.deliver(self.event("delete", customer, "memory", "MEM#000")))
        self.work("sweep")
        self.assertEqual(["MEM#001", "MEM#002"], self.copied(customer))
        self.assertEqual({"MEM#001", "MEM#002"}, {key for _, key in self.vectors(customer)})

    def test_a_customers_deletion_ends_their_copy_and_none_is_begun_again(self):
        customer = self.customer()
        entries = self.older(customer, 3)
        self.work("sweep")
        self.forget(*entries)
        self.assertEqual([], self.deliver(self.event("delete-customer", customer)))
        self.assertEqual(({}, []), (self.row(customer), self.vectors(customer)))
        self.older(customer, 3)
        self.work("sweep")
        self.assertEqual(({}, []), (self.row(customer), self.copied(customer)))

    def test_a_deletion_while_the_copy_runs_leaves_nothing(self):
        """Before each request of the copy, in turn."""
        from encoding_library.adapters import zilliz_copy
        from encoding_library.utils import vector_db

        self._patch(mock.patch.object(zilliz_copy, "GROUP_ROWS", 1))
        self._patch(mock.patch.object(vector_db, "_own_client", self._hooked(vector_db._own_client)))
        at, deleted = 0, True
        while deleted:
            at += 1
            customer = self.customer()
            entries, requests, deleted = self.older(customer, 2), 0, False

            def then():
                nonlocal requests, deleted
                requests += 1
                if requests == at:
                    deleted, self.then, running, self.running = True, None, self.running, None
                    self.forget(*entries)
                    self.assertEqual([], self.deliver(self.event("delete-customer", customer)))
                    self.running = running

            self.then = then
            self.work("sweep")
            self.then = None
            with self.subTest(before_request=at):
                self.assertEqual((2, True) if not deleted else (0, False),
                                 (len(self.copied(customer)), "state" in self.row(customer)))
                if deleted:
                    self.assertEqual(([], {}), (self.vectors(customer), self.row(customer)))
        self.assertGreater(at, 10)

    then = None

    def _hooked(self, own_client):
        test = self

        class Hooked:
            def __init__(self, client):
                self._client = client

            def __getattr__(self, name):
                if test.then is not None and test.running == "sweep" and name not in ("create_schema", "prepare_index_params"):
                    test.then()
                return getattr(self._client, name)

        return lambda *args, **kwargs: Hooked(own_client(*args, **kwargs))


class UndecidedTest(CopyCase, ReindexCase):
    """A customer who has moved to another model family and not said yet whether their older items are embedded again,
    while the vectors of those are still where the pipeline of before has left them."""

    def undecided(self, customer):
        self.give_key(customer, "openai")
        self.preferences(customer, indexChats=True, embeddingModel="text-embedding-3-small", embeddedFamily="voyage-4")

    def openai(self, customer) -> list:
        return self.vendors.accounts[self.key_of(customer, "openai")].requests

    def test_the_family_changes_while_a_reindex_waits(self):
        ann, ben = self.customer(), self.customer()
        self.older(ben, 3)
        entries = self.older(ann, 2)
        self.store(*self.stored(ann, 3)[2:])
        self.assertEqual([], self.deliver(self.event("reindex", ann)))
        upserts = [message for message, _ in self.sent if message["event"] == "upsert"]
        self.assertEqual(3, len(upserts))
        self.undecided(ann)
        self.assertEqual([], self.deliver(*upserts))
        self.assertEqual([("memory", "MEM#002", "pending")], self.queued(ann), "only what has no vectors, whoever else has some")
        self.assertEqual([], self.openai(ann))
        self.assertEqual(["MEM#000", "MEM#001", "MEM#002"], self.words(ann))

        self.preferences(ann, indexChats=True, embeddingModel="text-embedding-3-small", embeddedFamily="openai/text-embedding-3-small")
        self.assertEqual([], self.deliver(*upserts))
        self.assertEqual({"MEM#002", *(entry.key for entry in entries)}, {key for _, key, _ in self.queued(ann)})

    def test_an_item_is_no_older_one_because_its_store_was_away(self):
        customer = self.customer()
        self.older(customer, 1)
        self.store(*self.stored(customer, 2)[1:])
        self.assertEqual([], self.deliver(self.event("reindex", customer)))
        upserts = [message for message, _ in self.sent if message["event"] == "upsert"]
        self.undecided(customer)
        self.away = {self.host_of(customer)}
        self.assertEqual(["m0", "m1"], self.deliver(*upserts))
        self.assertEqual(([], []), (self.openai(customer), self.queued(customer)), "nothing is bought on a guess")
        self.away = set()
        self.assertEqual([], self.deliver(*upserts, tries=2))
        self.assertEqual([("memory", "MEM#001", "pending")], self.queued(customer))

    def test_a_late_deletion_of_a_conversation_that_is_there(self):
        from conformance import library

        customer = self.customer()
        chats = [library.exchange(customer, "C-1", key, f"Which kettle, {key}?", "The copper one.") for key in ("first", "second")]
        self.store(*chats)
        self.write_older(customer, *((chat, "Which kettle?") for chat in chats))
        self.undecided(customer)
        self.assertEqual([], self.deliver(self.event("delete", customer, "conversation", parent="C-1")))
        again, = [message for message, _ in self.sent if message["event"] == "reindex"]
        self.sent.clear()
        self.assertEqual([], self.deliver(again))
        self.assertEqual(["first", "second"], [message["itemKey"] for message, _ in self.sent])
        self.assertEqual([], self.deliver(*(message for message, _ in self.sent)))
        self.assertEqual(([], [], ["first", "second"]), (self.openai(customer), self.queued(customer), self.words(customer)))

    def test_a_lost_save_leaves_vectors_of_the_text_before(self):
        from conformance import library

        customer = self.customer()
        self.save(library.memory(customer, "MEM#1", "A kettle of copper."))
        self.work("sweep")
        self.finish(customer)
        self.work("poll")
        self.assertEqual(["memory of voyage-4"], [label for label, _ in self.vectors(customer)])
        self.write_older(customer, (library.memory(customer, "MEM#1", "A kettle of copper."), "A kettle of copper."))
        self.undecided(customer)
        self.store(library.memory(customer, "MEM#1", "A kettle of iron.", version=2))
        self.assertEqual(1, len(self.reindex(customer)))
        self.assertEqual([("memory", "MEM#1", "pending")], self.queued(customer))
