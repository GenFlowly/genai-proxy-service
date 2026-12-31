import json
import os
import time
from datetime import datetime, timezone
from pathlib import Path
from unittest import mock

from tests.test_index_events_lambda import KEYS, one_of_each
from tests.test_index_workers_lambda import HOUR, WorkersCase

EXAMPLE = json.loads((Path(__file__).parent / "fixtures" / "index_status.json").read_text())
NOTHING = {"pending": 0, "submitted": 0, "overdue": 0, "parked": 0, "oldestAt": None}


def seconds(at: str) -> float:
    return datetime.fromisoformat(at).timestamp()


class CustomerTest(WorkersCase):
    def counts(self, customer, kind="memory") -> tuple:
        shown = self.status(customer)["kinds"][kind]
        return tuple(shown[name] for name in ("pending", "submitted", "overdue", "parked"))

    def park(self, customer, key):
        row, = (row for row in self.queue(customer) if row.get("itemKey") == key)
        self.dynamodb.update_item(
            TableName="embedding-queue", Key={"pk": {"S": customer}, "sk": {"S": row["sk"]}},
            UpdateExpression="SET #s = :failed, queue = :queue", ExpressionAttributeNames={"#s": "state"},
            ExpressionAttributeValues={":failed": {"S": "failed"}, ":queue": {"S": "batch#failed"}})

    def test_a_customer_nothing_waits_for(self):
        shown = self.status(self.customer())
        self.assertEqual({"v", "at", "kinds", "holds", "workers"}, set(shown))
        self.assertEqual(1, shown["v"])
        self.assertLess(abs(seconds(shown["at"]) - time.time()), 5)
        self.assertEqual({
            "conversation": {"mode": "batch", **NOTHING}, "memory": {"mode": "batch", **NOTHING},
            "instruction": {"mode": "sync", **NOTHING},
            "part": {"mode": "sync", **NOTHING}}, shown["kinds"])
        self.assertEqual([], shown["holds"])

    def test_what_waits_what_is_at_the_vendor_and_what_was_given_up(self):
        customer = self.customer()
        began = time.time()
        self.memories(customer, 3)
        self.assertEqual((3, 0, 0, 0), self.counts(customer))
        self.work("sweep")
        self.assertEqual((0, 3, 0, 0), self.counts(customer))
        self.save(one_of_each(customer)[1])
        self.park(customer, "MEM#1")
        self.assertEqual((0, 3, 0, 1), self.counts(customer))
        self.assertTrue(began - 1 <= seconds(self.status(customer)["kinds"]["memory"]["oldestAt"]) <= time.time())
        self.assertEqual((0, 0, 0, 0), self.counts(customer, "part"))

    def test_the_oldest_is_the_one_that_waits_longest(self):
        customer = self.customer()
        self.memories(customer, 3)
        row = self.queue(customer)[1]
        oldest = float(row["queuedAt"]) - HOUR
        self.dynamodb.update_item(
            TableName="embedding-queue", Key={"pk": {"S": customer}, "sk": {"S": row["sk"]}},
            UpdateExpression="SET queuedAt = :at", ExpressionAttributeValues={":at": {"N": str(oldest)}})
        self.assertLess(abs(oldest - seconds(self.status(customer)["kinds"]["memory"]["oldestAt"])), 1)

    def test_what_was_given_up_is_neither_the_oldest_nor_late(self):
        customer = self.customer()
        self.memories(customer, 1)
        self.park(customer, "MEM#000")
        self.later(100 * HOUR)
        self.assertEqual({"mode": "batch", **NOTHING, "parked": 1}, self.status(customer)["kinds"]["memory"])

    def test_late_is_two_hours_and_for_a_batch_two_more_than_it_may_wait(self):
        customer = self.customer()
        self.vendors.accounts.pop(self.key_of(customer))
        self.save(*one_of_each(customer))
        for hours, late in ((1.9, set()), (2.1, {"instruction", "part"}), (13.9, {"instruction", "part"}),
                            (14.1, {"instruction", "part", "memory", "conversation"})):
            now = time.time
            with self.subTest(hours), mock.patch.object(time, "time", lambda: now() + hours * HOUR):
                self.assertEqual(late, {kind for kind, shown in self.status(customer)["kinds"].items() if shown["overdue"]})

    def test_a_kind_that_is_switched_is_late_by_its_new_way(self):
        customer = self.customer()
        self.memories(customer, 1)
        self.later(3 * HOUR)
        with mock.patch.dict(os.environ, RAG_TYPE_MODES="memory:sync"):
            shown = self.status(customer)["kinds"]
        self.assertEqual(("sync", 1), (shown["memory"]["mode"], shown["memory"]["overdue"]))
        self.assertEqual("batch", shown["part"]["mode"])

    def test_a_wait_says_why_and_until_when(self):
        customer = self.customer()
        self.vendors.accounts.pop(self.key_of(customer))
        self.save(one_of_each(customer)[2])
        self.work("embed")
        row, = (row for row in self.queue(customer) if row["sk"] == "hold")
        hold, = self.status(customer)["holds"]
        self.assertEqual({"code", "waits", "until"}, set(hold))
        self.assertEqual((row["code"], int(row["waits"])), (hold["code"], hold["waits"]))
        self.assertTrue(hold["code"])
        self.assertLessEqual(abs(seconds(hold["until"]) - float(row["until"])), 1)

    def test_more_than_dynamodb_reads_at_once(self):
        customer = self.customer()
        self.memories(customer, 5)
        whole = self._aws

        def in_pages(client, operation, given):
            return whole(client, operation, {**given, "Limit": 2} if operation == "Query" else given)

        with mock.patch.object(self, "_aws", in_pages):
            self.assertEqual((5, 0, 0, 0), self.counts(customer))


class ContractTest(WorkersCase):
    """The example that the proxy's tests read too."""

    def test_the_answer_has_the_examples_shape(self):
        from handlers.index_workers_lambda import WorkerFailed

        customer = self.customer()
        self.vendors.accounts.pop(self.key_of(customer))
        self.save(*one_of_each(customer))
        self.work("embed")
        where = self.breaks("Query", "embedding-queue")
        with self.assertRaises(WorkerFailed):
            self.work("poll")
        self.broken.pop(where)
        answer, example = self.status(customer), EXAMPLE["answer"]
        self.assertEqual({"customerId"}, set(EXAMPLE["request"]))
        self.assertEqual(self.shape(example["kinds"]["conversation"]), self.shape(answer["kinds"]["conversation"]))
        self.assertEqual(self.shape(example["workers"]["poll"]), self.shape(answer["workers"]["poll"]))
        self.assertEqual(self.shape(example["holds"][0]), self.shape(answer["holds"][0]))
        for name in ("kinds", "workers"):
            self.assertEqual(list(example[name]), list(answer[name]))
        self.assertEqual((set(example), example["v"]), (set(answer), answer["v"]))

    @staticmethod
    def shape(value: dict) -> dict:
        return {name: type(inner) for name, inner in value.items()}

    def test_what_is_no_request_is_refused_as_in_the_examples(self):
        from handlers.index_status_lambda import handler

        for example in EXAMPLE["refused"]:
            with self.subTest(example["request"]), self.runs("status"):
                self.assertEqual(example["answer"], handler(example["request"], None))


class OtherCustomersTest(WorkersCase):
    def test_it_tells_of_the_customer_who_was_asked_for_and_nobody_else(self):
        ann, ben = self.customer(), self.customer()
        self.memories(ann, 3)
        self.vendors.accounts.pop(self.key_of(ann))
        self.work("embed")
        self.work("sweep")
        shown = self.status(ben)
        self.assertEqual({"mode": "batch", **NOTHING}, shown["kinds"]["memory"])
        self.assertEqual([], shown["holds"])

    def test_it_names_no_customer_no_item_and_no_word(self):
        customer = self.customer()
        self.save(*one_of_each(customer))
        self.work("sweep")
        shown = json.dumps(self.status(customer))
        for word in (customer, "kettle", "C-1", *(f'"{key}"' for key in KEYS if key not in self.status(customer)["kinds"])):
            self.assertNotIn(word, shown)

    def test_what_is_no_request_is_refused_and_not_repeated(self):
        from handlers.index_status_lambda import handler

        ann = self.customer()
        for request, code in (
                (None, "bad_request"), ([], "bad_request"), ({}, "bad_request"), ({"customerId": ann, "all": True}, "bad_request"),
                ({"customerId": None}, "bad_customerId"), ({"customerId": [ann]}, "bad_customerId"),
                ({"customerId": ""}, "bad_customerId"), ({"customerId": f"deletion#{ann}"}, "bad_customerId"),
                ({"customerId": "worker#sweep"}, "bad_customerId"), ({"customerId": f"{ann}\n"}, "bad_customerId")):
            with self.subTest(request), self.runs("status"):
                self.assertEqual({"v": 1, "refused": code}, handler(request, None))
        self.assertEqual([], self.asked, "nothing was read for them")

    def test_a_table_that_cannot_be_read_is_no_answer(self):
        from handlers.index_status_lambda import StatusFailed

        self.breaks("Query", "embedding-queue")
        with self.assertRaises(StatusFailed) as failed:
            self.status(self.customer())
        self.assertEqual("InternalServerError", str(failed.exception))


class WorkersRunTest(WorkersCase):
    def runs_shown(self) -> dict:
        return self.status(self.customer())["workers"]

    def setUp(self):
        super().setUp()
        for operation in ("sweep", "poll", "embed_pending"):
            self.dynamodb.delete_item(TableName="embedding-queue",
                                      Key={"pk": {"S": f"worker#{operation}"}, "sk": {"S": "run"}})

    def test_each_worker_tells_when_it_ran_last(self):
        self.assertEqual({"sweep": None, "poll": None, "embed_pending": None}, self.runs_shown())
        self.work("sweep")
        self.later(HOUR)
        self.work("embed")
        shown = self.runs_shown()
        self.assertIsNone(shown["poll"])
        self.assertEqual(("done", "done"), (shown["sweep"]["result"], shown["embed_pending"]["result"]))
        self.assertAlmostEqual(HOUR, seconds(shown["embed_pending"]["at"]) - seconds(shown["sweep"]["at"]), delta=30)

    def test_a_run_that_fails_says_why_and_the_next_good_one_takes_its_place(self):
        from handlers.index_workers_lambda import WorkerFailed

        where = self.breaks("Query", "embedding-queue")
        with self.assertRaises(WorkerFailed):
            self.work("poll")
        self.broken.pop(where)
        shown = self.runs_shown()["poll"]
        self.assertEqual(("failed", "InternalServerError"), (shown["result"], shown["code"]))
        self.work("poll")
        shown = self.runs_shown()["poll"]
        self.assertEqual({"at", "result"}, set(shown))
        self.assertEqual("done", shown["result"])

    def test_before_there_is_a_postgres_it_says_so(self):
        self.parameters.clear()
        self.work("sweep")
        self.assertEqual("not_configured", self.runs_shown()["sweep"]["result"])

    def test_a_run_whose_end_cannot_be_kept_ends_as_it_did(self):
        customer = self.customer()
        self.memories(customer, 1)
        self.breaks("PutItem", "embedding-queue")
        self.assertEqual("done", self.work("embed")["result"])
        self.assertIsNone(self.runs_shown()["embed_pending"])

    def test_the_rows_of_the_workers_are_nobodys_items(self):
        self.work("sweep")
        self.assertEqual("done", self.work("sweep")["result"])
        self.assertEqual({}, self.states("worker#sweep"))
        self.assertGreater(datetime.now(timezone.utc).timestamp() + 1, seconds(self.runs_shown()["sweep"]["at"]))
