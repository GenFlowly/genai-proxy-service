import json
from datetime import datetime, timezone
from unittest import mock

from tests.test_index_events_lambda import KEYS, one_of_each
from tests.test_index_workers_lambda import WorkersCase


class ReindexCase(WorkersCase):
    def reindex(self, customer, kind=None) -> list[dict]:
        """Delivers a reindex and all that the indexer sends itself for it; the upserts."""
        first = len(self.sent)
        self.assertEqual([], self.deliver(self.event("reindex", customer, kind)))
        upserts = []
        while first < len(self.sent):
            self.assertLess(first, 50, "a list goes on and on")
            message = self.sent[first][0]
            first += 1
            self.assertEqual([], self.deliver(message))
            upserts += [message] if message["event"] == "upsert" else []
        return upserts

    def stored(self, customer, count):
        from conformance import library

        return [library.memory(customer, f"MEM#{n:03d}", f"A kettle, the {n}th.") for n in range(count)]

    def bought(self, customer) -> int:
        return len(self.vendors.accounts[self.key_of(customer)].requests)


class ReindexTest(ReindexCase):
    def test_what_was_saved_before_the_index_was_there_is_found(self):
        customer = self.customer()
        self.store(*one_of_each(customer))
        upserts = self.reindex(customer)
        self.assertEqual(KEYS, sorted(message["itemKey"] for message in upserts))
        self.assertEqual(KEYS, self.words(customer, "kettle"))
        self.assertEqual(["instruction", "part"], sorted(key for _, key in self.vectors(customer)))
        self.assertEqual(2, len(self.queued(customer)))

    def test_a_model_of_another_family_chosen_meanwhile_waits_for_the_customer(self):
        customer = self.customer()
        entries = one_of_each(customer)
        self.save(*entries)
        self.work("sweep")
        self.finish(customer)
        self.work("poll")
        before = self.vectors(customer)
        self.assertEqual(4, len({key for _, key in before}))
        self.assertEqual([], self.deliver(self.event("reindex", customer)))
        upserts = [message for message, _ in self.sent if message["event"] == "upsert"]
        self.assertEqual(4, len(upserts))

        self.give_key(customer, "openai")
        openai = self.vendors.accounts[self.key_of(customer, "openai")]
        self.preferences(customer, indexChats=True, embeddingModel="text-embedding-3-small", embeddedFamily="voyage-4")
        self.assertEqual([], self.deliver(*upserts))
        self.assertEqual(([], [], before, KEYS),
                         (openai.requests, self.queued(customer), self.vectors(customer), self.words(customer, "kettle")))

        self.save(entries[2])
        self.assertTrue(openai.requests, "what the customer saves is embedded with their model of now")
        self.preferences(customer, indexChats=True, embeddingModel="text-embedding-3-small",
                         embeddedFamily="openai/text-embedding-3-small")
        self.assertEqual([], self.deliver(*upserts))
        self.assertEqual(2, len(self.queued(customer)))
        self.assertEqual({"instruction", "part"}, {key for _, key in set(self.vectors(customer)) - set(before)})

    def test_nothing_older_is_queued_while_the_key_cannot_be_read(self):
        customer = self.customer()
        entries = one_of_each(customer)
        self.save(*entries)
        self.work("sweep")
        self.finish(customer)
        self.work("poll")
        before = self.vectors(customer)
        self.assertEqual([], self.deliver(self.event("reindex", customer)))
        upserts = [message for message, _ in self.sent if message["event"] == "upsert"]
        self.give_key(customer, "openai")
        self.preferences(customer, indexChats=True, embeddingModel="text-embedding-3-small", embeddedFamily="voyage-4")

        broken = self.breaks("Decrypt", service="kms")
        self.assertEqual(len(upserts), len(self.deliver(*upserts)), "they come again")
        self.assertEqual([], self.queued(customer))
        del self.broken[broken]
        self.assertEqual([], self.deliver(*upserts))
        self.assertEqual(([], before), (self.queued(customer), self.vectors(customer)))

    def test_a_key_that_can_never_be_read_costs_a_reindex_no_words(self):
        for code, comes_again in (("InvalidCiphertextException", False), ("ThrottlingException", True)):
            with self.subTest(code):
                customer = self.customer()
                entries = one_of_each(customer)
                self.store(*entries)
                self.assertEqual([], self.deliver(self.event("reindex", customer)))
                upserts, self.sent[:] = [message for message, _ in self.sent if message["event"] == "upsert"], []
                broken = self.breaks("Decrypt", service="kms", code=code)
                self.assertEqual(len(upserts) if comes_again else 0, len(self.deliver(*upserts)))
                self.assertEqual(len(entries), len(self.words(customer)))
                self.assertEqual([], self.queued(customer))
                del self.broken[broken]

    def test_a_guessed_model_queues_nothing_the_customer_has_not_said_yes_to(self):
        """While the settings can't be read the model is a guess, and older vectors look like those of the model in use."""
        customer = self.customer()
        entries = one_of_each(customer)
        self.save(*entries)
        self.work("sweep")
        self.finish(customer)
        self.work("poll")
        before = self.vectors(customer)
        self.assertEqual([], self.deliver(self.event("reindex", customer)))
        upserts = [message for message, _ in self.sent if message["event"] == "upsert"]
        self.give_key(customer, "openai")
        self.preferences(customer, indexChats=True, embeddingModel="text-embedding-3-small", embeddedFamily="voyage-4")
        self.postgres.run("rag_writer", 'DELETE FROM rag.rag_chunks WHERE "partition" = %s', (customer,))

        broken = self.breaks("GetItem", "CustomerPreferences")
        self.assertEqual(len(upserts), len(self.deliver(*upserts)))
        self.assertEqual((len(entries), []), (len(self.words(customer)), self.queued(customer)))
        del self.broken[broken]
        self.assertEqual([], self.deliver(*upserts))
        self.assertEqual(([], before), (self.queued(customer), self.vectors(customer)))

    def test_only_the_kind_that_was_asked_for(self):
        customer = self.customer()
        self.store(*one_of_each(customer))
        self.assertEqual(["memory"], [message["kind"] for message in self.reindex(customer, "memory")])
        self.assertEqual(["MEM#1"], self.words(customer))

    def test_what_is_as_it_was_is_not_paid_for_again(self):
        customer = self.customer()
        self.save(*one_of_each(customer))
        self.work("sweep")
        self.finish(customer)
        self.work("poll")
        before = self.words(customer), self.vectors(customer), self.bought(customer)
        self.assertEqual((KEYS, 4), (before[0], len({key for _, key in before[1]})))

        self.assertEqual(4, len(self.reindex(customer)))
        self.assertEqual(before, (self.words(customer), self.vectors(customer), self.bought(customer)))
        self.assertEqual([], self.queued(customer))

    def test_an_item_in_a_batch_job_is_not_sent_a_second_time(self):
        customer = self.customer()
        self.memories(customer, 3)
        self.work("sweep")
        self.assertEqual(3, len(self.reindex(customer)))
        self.assertEqual({"submitted": 3}, self.states(customer))
        self.work("sweep")
        self.assertEqual(1, len(self.jobs(customer)))

    def test_what_was_given_up_is_tried_again(self):
        customer = self.customer()
        self.memories(customer, 1)
        row, = self.queue(customer)
        self.dynamodb.update_item(
            TableName="embedding-queue", Key={"pk": {"S": customer}, "sk": {"S": row["sk"]}},
            UpdateExpression="SET #s = :failed, queue = :queue", ExpressionAttributeNames={"#s": "state"},
            ExpressionAttributeValues={":failed": {"S": "failed"}, ":queue": {"S": "batch#failed"}})
        self.reindex(customer)
        self.assertEqual({"pending": 1}, self.states(customer))

    def test_a_wait_of_the_customer_goes_on(self):
        customer = self.customer()
        self.store(*one_of_each(customer))
        account = self.vendors.accounts.pop(self.key_of(customer))
        self.reindex(customer, "instruction")
        self.work("embed")
        hold, = (row for row in self.queue(customer) if row["sk"] == "hold")
        self.vendors.accounts[self.key_of(customer)] = account
        bought = self.bought(customer)

        self.reindex(customer)
        self.assertEqual([hold], [row for row in self.queue(customer) if row["sk"] == "hold"])
        self.assertEqual((bought, []), (self.bought(customer), self.vectors(customer)))
        self.assertEqual({"pending": 4}, self.states(customer))
        self.assertEqual(KEYS, self.words(customer), "the words do not wait")

    def test_chats_stay_out_without_a_yes(self):
        customer = self.customer(index_chats=False)
        self.store(*one_of_each(customer))
        self.reindex(customer)
        self.assertEqual(KEYS, self.words(customer))
        self.assertNotIn("conversation", [kind for kind, _, _ in self.queued(customer)])

    def test_a_conversation_put_away_is_not_brought_back(self):
        from conformance import library

        customer = self.customer()
        self.store(library.exchange(customer, "C-gone", "gone", "Which kettle?", "None.", archived_at="2026-12-22T10:00:00Z"))
        self.assertEqual([], self.reindex(customer))


class OtherCustomersTest(ReindexCase):
    def test_a_reindex_reads_and_writes_only_its_own_customers_items(self):
        ann, ben = self.customer(), self.customer()
        self.store(*one_of_each(ann))
        self.save(*self.stored(ben, 2))
        self.assertEqual([], self.reindex(self.customer()))
        self.assertEqual(["MEM#000", "MEM#001"], [message["itemKey"] for message in self.reindex(ben)])
        self.assertEqual({ben}, {message["customerId"] for message, _ in self.sent})
        self.assertEqual(([], [], []), (self.words(ann), self.queue(ann), self.vectors(ann)))

    def test_what_is_sent_for_a_customer_who_is_deleted_by_then_leaves_nothing(self):
        customer = self.customer()
        entries = one_of_each(customer)
        self.store(*entries)
        self.assertEqual([], self.deliver(self.event("reindex", customer)))
        late = [message for message, _ in self.sent]
        self.forget(*entries)
        self.assertEqual([], self.deliver(self.event("delete-customer", customer)))
        for table, key in (("CustomerVendorApiKeys", {"aiVendor": {"S": "VOYAGE"}}), ("CustomerVectorDBConfig", {})):
            self.dynamodb.delete_item(TableName=table, Key={"customerId": {"S": customer}, **key})
        self.assertEqual([], self.deliver(*late))
        self.assertEqual(([], []), (self.words(customer), self.vectors(customer)))
        self.assertEqual([], self.queue(customer))


class PagesTest(ReindexCase):
    """Three upserts a second, for as long as SQS holds one back."""

    def setUp(self):
        super().setUp()
        from services import index_reindex

        self.module = index_reindex

    def test_the_upserts_are_spread_and_never_in_the_way_of_a_save(self):
        customer = self.customer()
        self.store(*self.stored(customer, 7))
        before = datetime.now(timezone.utc)
        self.assertEqual([], self.deliver(self.event("reindex", customer)))
        self.assertEqual([0, 0, 0, 1, 1, 1, 2], [delay for _, delay in self.sent])
        self.assertEqual({"reindex"}, set(self.groups), "one for all customers, so that SQS serves everybody's saves first")
        for message, delay in self.sent:
            # Of what is late the queue's own delay is no part.
            waits = (datetime.fromisoformat(message["occurredAt"]) - before).total_seconds()
            self.assertTrue(delay <= waits < delay + 5, (delay, waits))
        self.assertLessEqual(self.module.PAGE_SECONDS, 900, "SQS takes no longer delay")

    def test_a_long_list_goes_on_where_the_page_ended(self):
        from conformance import library

        customer = self.customer()
        # Listed by their conversations, not by their own keys.
        chats = [library.exchange(customer, f"C-{n}", key, "Which kettle?", "The copper one.")
                 for n, key in enumerate("zyxw", start=2)]
        entries = [*one_of_each(customer), *chats, *self.stored(customer, 7)]
        self.store(*entries)
        with mock.patch.object(self.module, "ITEMS_PER_SECOND", 2), mock.patch.object(self.module, "PAGE_SECONDS", 2):
            upserts = self.reindex(customer)
        self.assertEqual(sorted((entry.kind, entry.key) for entry in entries),
                         sorted((message["kind"], message["itemKey"]) for message in upserts), "each of them once")
        self.assertEqual([4, 4, 4, 3], self.pages())
        self.assertEqual({"reindex"}, set(self.groups), "one for all customers, so that SQS serves everybody's saves first")

    def pages(self) -> list[int]:
        """How many upserts each page sent."""
        out = [0]
        for message, delay in self.sent:
            if message["event"] == "reindex":
                self.assertEqual(2, delay)
                out.append(0)
            else:
                out[-1] += 1
        return out

    def test_the_place_is_kept_when_the_last_item_is_deleted_meanwhile(self):
        customer = self.customer()
        self.store(*self.stored(customer, 4))
        with mock.patch.object(self.module, "ITEMS_PER_SECOND", 2), mock.patch.object(self.module, "PAGE_SECONDS", 1):
            self.deliver(self.event("reindex", customer))
            following = self.sent.pop()[0]
            self.assertEqual(("reindex", '["memory", "", "MEM#001"]'), (following["event"], following["after"]))
            self.source.delete("memory", {"customerId": customer, "memoryId": "MEM#001"})
            self.deliver(following)
        self.assertEqual(["MEM#000", "MEM#001", "MEM#002", "MEM#003"],
                         [message["itemKey"] for message, _ in self.sent])

    def test_when_the_time_is_over_the_next_page_goes_on(self):
        customer = self.customer()
        self.store(*self.stored(customer, 5))
        send, clock = self._sqs_SendMessage, self.clock()

        def slow(client, given):
            clock.on += 40
            return send(client, given)

        with mock.patch.object(self, "_sqs_SendMessage", slow):
            upserts = self.reindex(customer)
        self.assertEqual([f"MEM#{n:03d}" for n in range(5)], [message["itemKey"] for message in upserts])
        self.assertEqual([4, 1], self.lengths())

    def lengths(self) -> list[int]:
        out = [0]
        for message, _ in self.sent:
            out[-1:] = [out[-1], 0] if message["event"] == "reindex" else [out[-1] + 1]
        return out

    @staticmethod
    def chat(customer, n) -> str:
        """The table of messages knows no customers."""
        return f"C-{customer}-{n}"

    def chats(self, customer, conversations, exchanges):
        from conformance import library

        return [library.exchange(customer, self.chat(customer, c), f"{c}-{n}", f"Which kettle, {n}?", "The copper one.")
                for c in range(conversations) for n in range(exchanges)]

    def reads_last(self, clock, seconds):
        """Every Query of a conversation's messages takes so long; the conversations read."""
        read, aws = [], self._aws

        def slow(client, operation, given):
            if operation == "Query" and given["TableName"] == self.source.tables.messages:
                clock.on += seconds
                read.append(given["ExpressionAttributeValues"][":pk"]["S"])
            return aws(client, operation, given)

        self._patch(mock.patch.object(self, "_aws", slow))
        return read

    def test_a_list_that_takes_longer_to_read_than_a_run_has_goes_on_where_it_was(self):
        customer = self.customer()
        self.store(*self.chats(customer, 5, 2))
        read = self.reads_last(self.clock(), 20)
        self.assertEqual([], self.deliver(self.event("reindex", customer)))
        upserts, following = [message["itemKey"] for message, _ in self.sent[:-1]], self.sent[-1][0]
        self.assertEqual((["0-0", "0-1", "1-0", "1-1", "2-0", "2-1"], ["conversation", self.chat(customer, 2), "2-1"]),
                         (upserts, json.loads(following["after"])))
        read.clear()
        self.sent.clear()
        self.assertEqual([], self.deliver(following))
        self.assertEqual(["3-0", "3-1", "4-0", "4-1"], [message["itemKey"] for message, _ in self.sent])
        self.assertEqual([self.chat(customer, n) for n in (2, 3, 4)], read, "what was sent before is not read again")

    def test_a_long_conversation_goes_on_in_its_middle(self):
        customer = self.customer()
        self.store(*self.chats(customer, 2, 5))
        with mock.patch.object(self.module, "ITEMS_PER_SECOND", 3), mock.patch.object(self.module, "PAGE_SECONDS", 1):
            upserts = self.reindex(customer)
        self.assertEqual([f"{c}-{n}" for c in range(2) for n in range(5)], [message["itemKey"] for message in upserts])
        self.assertEqual([3, 3, 3, 1], self.lengths())

    def test_of_one_conversation_only_its_own_exchanges_are_sent(self):
        ann, ben = self.customer(), self.customer()
        self.store(*self.chats(ann, 3, 3), *self.stored(ann, 1))
        for customer, sent in ((ann, ["1-0", "1-1", "1-2"]), (ben, [])):
            self.sent.clear()
            with mock.patch.object(self.module, "ITEMS_PER_SECOND", 2), mock.patch.object(self.module, "PAGE_SECONDS", 1):
                self.assertEqual([], self.deliver(self.event("reindex", customer, "conversation", parent=self.chat(ann, 1))))
                while self.sent[-1:] and self.sent[-1][0]["event"] == "reindex":
                    self.assertEqual([], self.deliver(self.sent.pop()[0]))
            self.assertEqual(sent, [message["itemKey"] for message, _ in self.sent])

    def test_a_list_that_cannot_be_read_in_time_fails_and_is_not_begun_for_ever(self):
        customer = self.customer()
        self.store(*self.chats(customer, 1, 2))
        self.reads_last(self.clock(), 160)
        self.assertEqual(["m0"], self.deliver(self.event("reindex", customer)))
        self.assertEqual([], self.sent)
        self.assertEqual(1, self.counted("index_events_total", operation="reindex", code="reindex_list_too_long"))

    def test_the_next_try_sends_all_of_what_a_killed_one_began(self):
        customer = self.customer()
        self.store(*one_of_each(customer))
        send = self._sqs_SendMessage

        def dies(client, given):
            if len(self.sent) == 3:
                raise KeyboardInterrupt()
            return send(client, given)

        with mock.patch.object(self, "_sqs_SendMessage", dies), self.assertRaises(KeyboardInterrupt):
            self.deliver(self.event("reindex", customer))
        self.assertEqual(3, len(self.sent))
        self.new_process()
        self.reindex(customer)
        self.deliver(*(message for message, _ in self.sent[:3]))
        self.assertEqual(KEYS, self.words(customer))
        self.assertEqual(2, len(self.queued(customer)))
        self.assertEqual(["instruction", "part"], sorted(key for _, key in self.vectors(customer)))

    def test_a_read_that_fails_sends_nothing(self):
        customer = self.customer()
        self.store(*one_of_each(customer))
        self.breaks("Query", self.environment["PARTS_TABLE"])
        self.assertEqual(["m0"], self.deliver(self.event("reindex", customer)))
        self.assertEqual([], self.sent)

    def test_a_place_in_no_list_is_refused(self):
        customer = self.customer()
        wrong = ("memory", "3", "null", '["memory", "MEM#000"]', '["email", "", "1"]', '["memory", "C-1", "MEM#000"]',
                 '["conversation", "", "first"]', '["memory", "", 1]', '[["memory"], "", "1"]')
        for after in wrong:
            self.assertEqual(["m0"], self.deliver(self.event("reindex", customer, after=after)), after)
        self.assertEqual(len(wrong), self.counted("index_events_total", operation="reindex", code="bad_after"))
