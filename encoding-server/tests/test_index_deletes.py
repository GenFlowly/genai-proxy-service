import itertools
import json
import math
import time
import unittest
from datetime import datetime, timezone
from unittest import mock

from tests.index_env import needs_index_packages
from tests.index_stack import IndexCase, PLATFORM_HOST, Slow, sealed

LATER = 15 * 60
EMPTY = ([], [], [])


class DeletesCase(IndexCase):
    def deleted_now(self, customer) -> dict:
        """The customer's deletion, from this moment: it goes on by itself for a day."""
        return self.event("delete-customer", customer, occurredAt=datetime.now(timezone.utc).isoformat())

    def rounds_of(self, message, clock):
        """The event, and what it sends itself, each when SQS brings it. Yields after each one that is not the last, with
        the minutes since the first."""
        begin = clock.on
        while True:
            self.sent.clear()
            self.assertEqual([], self.deliver(message))
            if not self.sent:
                return
            yield round((clock.on - begin) / 60)
            (message, delay), = self.sent
            self.assertEqual(LATER, delay)
            clock.on += delay

    def setUp(self):
        super().setUp()
        self.ann, self.ben = self.customer(), self.customer()
        for customer in (self.ann, self.ben):
            self.save(*self.items(customer))
            self.vectors_of_all(customer)
            self.save(self.exchange(customer, "waiting", "C-1"))
        self.bens = self.state(self.ben)

    def exchange(self, customer, key, conversation):
        from conformance import library

        return library.exchange(customer, conversation, key, f"Which kettle, {key}?", "The copper one.")

    def items(self, customer):
        from conformance import library

        return [
            self.exchange(customer, "first", "C-1"), self.exchange(customer, "second", "C-1"),
            self.exchange(customer, "other", "C-2"),
            library.memory(customer, "MEM#1", "Has a kettle of copper."),
            library.versioned(customer, "instruction", "instruction", "Shopping", "Compare the kettles."),
            library.versioned(customer, "part", "part", "Tone", "Speak of the kettle kindly."),
        ]

    def vectors_of_all(self, customer):
        self.work("sweep")
        account = self.vendors.accounts[self.key_of(customer)]
        for job_id, batch in account.batches.items():
            if batch["status"] == "validating":
                account.finish(job_id)
        self.work("poll")

    def state(self, customer):
        return self.words(customer), self.vectors(customer), self.queued(customer)

    def keys(self, customer):
        return {key for _, key in self.vectors(customer)}

    def forget_records(self, customer, *whats):
        """All the customer's rows, or those of some tables, items or conversations."""
        self.forget(*self.items(customer), self.exchange(customer, "waiting", "C-1"),
                    only=lambda entry, what: not whats or {what, entry.key, entry.parent} & set(whats))

    def end_jobs_at_the_vendor(self, customer):
        """The vendor has stopped what it was told to stop."""
        account = self.vendors.accounts[self.key_of(customer)]
        for job_id, batch in account.batches.items():
            if batch["status"] == "cancelling":
                account.settle(job_id)

    def second_pass(self):
        """The events the indexer sent itself, delivered when they are due; which came back."""
        due, self.sent[:] = [message for message, _ in self.sent], []
        return self.deliver(*due)

    def revive(self, customer, *kinds, vectors=None):
        """What a Lambda that is killed while it writes leaves behind."""
        from encoding_library.core.index.vectors import VectorRow
        from services import index_rag

        rag = index_rag.index()
        spec = rag.spec("voyage/voyage-4-large")
        for entry in self.items(customer):
            if entry.kind in kinds or entry.key in kinds:
                (vectors or rag.vectors).upsert(customer, entry.kind, spec, [
                    VectorRow(entry.key, 0, [1.0] + [0.0] * 1023, version=1, text="left over", parent=entry.parent)])

    def on_platform(self, customer):
        """The vectors the customer has on the platform's cluster; written through the same guarded client."""
        from encoding_library.adapters.zilliz import ZillizVectors
        from encoding_library.utils.vector_db import get_milvus_clients_for_delete, is_platform_client

        client, = filter(is_platform_client, get_milvus_clients_for_delete(customer))
        return ZillizVectors(lambda _: client)


@needs_index_packages
class PutBackTest(unittest.TestCase):
    def test_what_is_saved_again_meanwhile_can_ask_for_the_customers_model_of_then(self):
        from services import index_customers, index_deletes
        from services.index_events import IndexEvent

        rag = mock.Mock()
        rag.remove_leftovers.return_value = mock.Mock(next=None, unknown=0)
        with mock.patch.object(index_customers, "target_to_save", return_value=None):
            for item, run in (("n", 1), (None, 2)):
                index_deletes.delete(rag, IndexEvent("delete", "CU-1", datetime.now(timezone.utc), "memory", item_key=item, run=run),
                                     mock.Mock(), time.time() + 100)
        self.assertEqual([index_customers.target] * 2, [call.kwargs["targets"] for call in rag.remove_leftovers.call_args_list])


class ItemTest(DeletesCase):
    def test_an_item_leaves_the_words_the_vectors_and_the_queue(self):
        for kind, key in (("memory", "MEM#1"), ("instruction", "instruction"), ("part", "part")):
            with self.subTest(kind=kind):
                self.forget_records(self.ann, kind)
                self.assertEqual([], self.deliver(self.event("delete", self.ann, kind, key)))
                self.assertNotIn(key, self.words(self.ann))
                self.assertNotIn(key, self.keys(self.ann))
                (second, delay), = self.sent
                self.assertEqual((2, LATER), (second["pass"], delay))
                self.assertEqual([], self.second_pass())
                self.assertEqual([], self.sent)
        self.assertEqual(self.bens, self.state(self.ben))

    def test_one_exchange_goes_and_the_conversation_stays(self):
        self.forget_records(self.ann, "first")
        self.store(self.exchange(self.ann, "second", "C-1"))
        self.assertEqual([], self.deliver(self.event("delete", self.ann, "conversation", "first", "C-1")))
        self.assertEqual({"other", "second"}, self.keys(self.ann) & {"first", "second", "other"})
        self.assertIn("second", self.words(self.ann))

    def test_an_item_that_waits_for_its_vectors_leaves_the_queue(self):
        self.source.delete("message", {"conversationId": "C-1", "messageId": "waiting"})
        self.assertEqual([], self.deliver(self.event("delete", self.ann, "conversation", "waiting", "C-1")))
        self.assertEqual([], self.queued(self.ann))

    def test_an_event_that_comes_after_the_item_was_restored_takes_nothing(self):
        before = self.state(self.ann)
        self.assertEqual([], self.deliver(self.event("delete", self.ann, "memory", "MEM#1")))
        self.assertEqual([], self.second_pass())
        self.assertEqual(before, self.state(self.ann))

    def test_an_event_that_names_another_conversation_takes_nothing(self):
        before = self.state(self.ann)
        for name in ("delete", "upsert"):
            for conversation in ("C-2", "nowhere"):
                with self.subTest(name, conversation=conversation):
                    self.assertEqual([], self.deliver(self.event(name, self.ann, "conversation", "first", conversation)))
                    self.assertEqual([], self.second_pass())
                    self.assertEqual(before, self.state(self.ann))

    def test_an_event_that_names_another_conversation_takes_nothing_of_a_save_beside_it(self):
        """The first save of an exchange writes while the event finds no record under its own conversation."""
        from encoding_library.core.pipeline import leftovers
        from services import index_rag

        for number, (name, more) in enumerate((("delete", {}), ("delete", {"pass": 2}), ("upsert", {}))):
            for place in ("record", "words", "vectors"):
                with self.subTest(name, place=place, **more):
                    entry = self.exchange(self.ann, f"new-{number}-{place}", "C-1")
                    self.store(entry)
                    at = {"record": (leftovers, "_is_there"), "words": (index_rag.index().text, "version"),
                          "vectors": (index_rag.index().vectors, "keys")}[place]
                    asked, saved = getattr(*at), []

                    def ask_and_save(*args, **given):
                        answer = asked(*args, **given)
                        patch.stop()
                        saved.append(self.deliver(self.upsert(entry)))
                        self.running = "indexer"
                        return answer

                    patch = mock.patch.object(*at, ask_and_save)
                    patch.start()
                    self.assertEqual([], self.deliver(
                        self.event(name, self.ann, "conversation", entry.key, "C-9", **more)))
                    if place == "record" and not saved:
                        # Nothing is stored of the exchange yet, so nobody asked for its record.
                        patch.stop()
                        continue
                    self.assertEqual([[]], saved)
                    self.assertIn(entry.key, self.words(self.ann))
                    self.assertIn(("conversation", entry.key, "pending"), self.queued(self.ann))

    def test_what_a_killed_lambda_left_is_gone_after_the_second_pass(self):
        self.forget_records(self.ann, "memory")
        self.deliver(self.event("delete", self.ann, "memory", "MEM#1"))
        self.revive(self.ann, "memory")
        self.assertIn("MEM#1", self.keys(self.ann))
        self.assertEqual([], self.second_pass())
        self.assertNotIn("MEM#1", self.keys(self.ann))

    def test_what_was_saved_again_in_between_stays(self):
        self.forget_records(self.ann, "instruction")
        self.deliver(self.event("delete", self.ann, "instruction", "instruction"))
        self.save(self.items(self.ann)[4])
        self.assertEqual([], self.second_pass())
        self.assertIn("instruction", self.words(self.ann))
        self.assertIn("instruction", self.keys(self.ann))

    def test_a_save_that_is_told_of_after_the_deletion_brings_nothing_back(self):
        """The proxy may send a stored event of a save long after the item is gone (its IndexEvents)."""
        for entry in self.items(self.ann):
            with self.subTest(kind=entry.kind, key=entry.key):
                self.forget_records(self.ann, entry.key)
                late = self.upsert(entry)
                delete = self.event("delete", self.ann, entry.kind, entry.key, entry.parent)
                # In either order, twice, and with the deletion's own event not there yet.
                for order in ([late], [delete, late], [late, delete], [late, late]):
                    self.sent.clear()
                    self.assertEqual([], self.deliver(*order))
                    self.assertEqual([], self.second_pass())
                    self.assertNotIn(entry.key, self.words(self.ann))
                    self.assertNotIn(entry.key, self.keys(self.ann))
                    self.assertNotIn(entry.key, [key for _, key, _ in self.queued(self.ann)])
        self.assertEqual(self.bens, self.state(self.ben))

    def test_a_read_or_a_store_that_fails_deletes_nothing_and_comes_again(self):
        before = self.state(self.ann)
        self.breaks("GetItem", self.source.tables.memories)
        self.assertEqual(["m0"], self.deliver(self.event("delete", self.ann, "memory", "MEM#1")))
        self.assertEqual((before, []), (self.state(self.ann), self.sent))


class ConversationTest(DeletesCase):
    def test_every_exchange_goes_when_no_row_is_left_to_list_them(self):
        self.forget_records(self.ann, "C-1")
        self.assertEqual([], self.deliver(self.event("delete", self.ann, "conversation", parent="C-1")))
        self.assertEqual(["MEM#1", "instruction", "other", "part"], self.words(self.ann))
        self.assertEqual({"other"}, self.keys(self.ann) & {"first", "second", "other"})
        self.assertEqual([], self.queued(self.ann))
        self.assertEqual(self.bens, self.state(self.ben))

        self.revive(self.ann, "first", "second", "other")
        self.assertEqual([], self.second_pass())
        self.assertEqual({"other"}, self.keys(self.ann) & {"first", "second", "other"})

    def test_an_event_that_comes_after_the_conversation_was_restored_takes_nothing(self):
        before = self.state(self.ann)
        self.assertEqual([], self.deliver(self.event("delete", self.ann, "conversation", parent="C-1"), tries=5))
        self.assertEqual(before, self.state(self.ann))
        self.assertEqual(["reindex", "delete"], [message["event"] for message, _ in self.sent])
        self.assertEqual([], self.second_pass())
        self.assertEqual(before, self.state(self.ann))
        self.assertEqual({"upsert"}, {message["event"] for message, _ in self.sent}, "it ends here")
        self.assertEqual([], self.second_pass())
        self.assertEqual((before, []), (self.state(self.ann), self.sent))

    def test_of_a_conversation_that_is_back_goes_what_has_no_record(self):
        self.source.delete("message", {"conversationId": "C-1", "messageId": "first"})
        self.assertEqual([], self.deliver(self.event("delete", self.ann, "conversation", parent="C-1")))
        self.assertEqual([], self.second_pass())
        self.assertNotIn("first", self.words(self.ann))
        self.assertNotIn("first", self.keys(self.ann))
        self.assertLessEqual({"second", "waiting"}, set(self.words(self.ann)))
        self.assertIn("second", self.keys(self.ann))

    def test_whether_a_conversation_is_there_is_asked_once_and_not_of_each_exchange(self):
        self.asked.clear()
        self.assertEqual([], self.deliver(self.event("delete", self.ann, "conversation", parent="C-1")))
        self.assertEqual([("GetItem", self.source.tables.conversations)],
                         [(operation, table) for _, service, operation, table, _ in self.asked if service == "dynamodb"])

    def restored_while(self, moment):
        """The event of a conversation that is restored right before its exchanges are deleted, or right after."""
        from services import index_rag

        self.forget_records(self.ann, "C-1")
        rag = index_rag.index()
        delete = rag.delete_parent

        def meanwhile(*given):
            running, self.running = self.running, None
            if moment == "before":
                self.store(*self.items(self.ann), self.exchange(self.ann, "waiting", "C-1"))
            deleted = delete(*given)
            if moment == "after":
                self.store(*self.items(self.ann), self.exchange(self.ann, "waiting", "C-1"))
            self.running = running
            return deleted

        with mock.patch.object(rag, "delete_parent", meanwhile):
            self.assertEqual([], self.deliver(self.event("delete", self.ann, "conversation", parent="C-1")))

    def test_a_conversation_restored_while_it_is_deleted_is_indexed_again(self):
        for moment in ("before", "after"):
            with self.subTest(moment):
                self.sent.clear()
                self.groups.clear()
                self.restored_while(moment)
                self.assertEqual(["MEM#1", "instruction", "other", "part"], self.words(self.ann))
                (again, delay), (late, _) = self.sent
                self.assertEqual(("reindex", "conversation", "C-1", 0), (again["event"], again["kind"], again["parentKey"], delay))
                self.assertEqual(("delete", 2), (late["event"], late["pass"]))

                self.sent.clear()
                self.assertEqual([], self.deliver(again))
                self.assertEqual({"first", "second", "waiting"}, {message["itemKey"] for message, _ in self.sent})
                self.assertEqual({self.ann}, set(self.groups), "with the customer's own saves, not after everybody's")
                self.assertEqual([], self.deliver(*(message for message, _ in self.sent), late))
                self.assertLessEqual({"first", "second", "waiting"}, set(self.words(self.ann)))
                self.vectors_of_all(self.ann)
                self.assertLessEqual({"first", "second", "waiting"}, self.keys(self.ann))
                self.assertEqual(self.bens[0], self.words(self.ben))

    def test_a_conversation_restored_before_a_deletion_that_was_cut_short_is_indexed_again(self):
        """Its own events have run by then, so nobody else brings the words back."""
        from services import index_rag

        self.forget_records(self.ann, "C-1")
        rag, message = index_rag.index(), self.event("delete", self.ann, "conversation", parent="C-1")
        delete, before = rag.delete_parent, self.state(self.ann)

        def killed_after(*given):
            running, self.running = self.running, None
            self.store(*self.items(self.ann), self.exchange(self.ann, "waiting", "C-1"))
            self.running = running
            delete(*given)
            raise KeyboardInterrupt

        with mock.patch.object(rag, "delete_parent", killed_after), self.assertRaises(KeyboardInterrupt):
            self.deliver(message)
        self.assertEqual((["MEM#1", "instruction", "other", "part"], []), (self.words(self.ann), self.sent))
        self.running = None
        self.new_process()
        self.assertEqual([], self.deliver(message, tries=2))
        self.assertEqual([], self.second_pass())
        self.assertEqual([], self.second_pass())
        self.vectors_of_all(self.ann)
        self.assertEqual(before[0], self.words(self.ann))
        self.assertEqual({"first", "second", "other", "waiting", "MEM#1", "instruction", "part"},
                         self.keys(self.ann))
        self.assertEqual(self.bens[:2], self.state(self.ben)[:2])

    def test_a_record_that_cannot_be_read_deletes_nothing(self):
        before = self.state(self.ann)
        self.forget_records(self.ann, "C-1")
        broken = self.breaks("GetItem", self.source.tables.conversations)
        self.assertEqual(["m0"], self.deliver(self.event("delete", self.ann, "conversation", parent="C-1")))
        self.assertEqual((before, []), (self.state(self.ann), self.sent))
        del self.broken[broken]

    def test_the_words_go_also_while_the_cluster_is_away(self):
        self.forget_records(self.ann, "C-1")
        self.away.add(self.host_of(self.ann))
        self.assertEqual(["m0"], self.deliver(self.event("delete", self.ann, "conversation", parent="C-1")))
        self.assertEqual(["MEM#1", "instruction", "other", "part"], self.words(self.ann))

    def test_the_second_pass_goes_on_in_an_event_of_its_own(self):
        from handlers import index_events_lambda
        from services import index_actions, index_deletes
        from services.index_events import parse

        self.forget_records(self.ann, "conversation", "message")
        self.revive(self.ann, "conversation")
        self.sent.append((self.event("delete", self.ann, "conversation", parent="C-1", **{"pass": 2}), 0))
        runs = 0
        with mock.patch.object(index_deletes, "PAGE", 1):
            while self.sent:
                message, _ = self.sent.pop()
                index_actions.act(parse(json.dumps(message)), index_events_lambda._send, deadline=time.time() + 20)
                runs += 1
        self.assertGreater(runs, 2)
        self.assertEqual({"other"}, self.keys(self.ann) & {"first", "second", "other"})


class IndexedChatsTest(DeletesCase):
    """"Delete my indexed chats"."""

    def test_the_vectors_go_and_the_words_stay(self):
        words = self.words(self.ann)
        self.preferences(self.ann, indexChats=False)
        self.assertEqual([], self.deliver(self.event("delete-vectors", self.ann, "conversation")))
        self.assertEqual({"MEM#1", "instruction", "part"}, self.keys(self.ann))
        self.assertEqual((words, []), (self.words(self.ann), self.queued(self.ann)))
        self.assertEqual(self.bens, self.state(self.ben))

        self.revive(self.ann, "conversation")
        self.assertEqual([], self.second_pass())
        self.assertEqual({"MEM#1", "instruction", "part"}, self.keys(self.ann))

    def test_vectors_allowed_again_in_between_stay(self):
        self.preferences(self.ann, indexChats=False)
        self.deliver(self.event("delete-vectors", self.ann, "conversation"))
        self.preferences(self.ann, indexChats=True)
        self.revive(self.ann, "first")
        self.assertEqual([], self.second_pass())
        self.assertIn("first", self.keys(self.ann))

    def test_a_setting_that_cannot_be_read_deletes_nothing_in_the_second_pass(self):
        self.preferences(self.ann, indexChats=False)
        self.deliver(self.event("delete-vectors", self.ann, "conversation"))
        self.revive(self.ann, "first")
        broken = self.breaks("GetItem", "CustomerPreferences")
        message = self.sent[0][0]
        self.assertEqual(["m0"], self.deliver(message))
        self.assertIn("first", self.keys(self.ann))
        del self.broken[broken]
        self.assertEqual([], self.deliver(message))
        self.assertNotIn("first", self.keys(self.ann))


class LateIndexedChatsTest(DeletesCase):
    """"Delete my indexed chats" that comes after the customer has gone on."""
    ASKED, BEFORE, AFTER = "2026-12-24T08:00:00Z", "2026-12-23T08:00:00Z", "2026-12-25T08:00:00Z"

    def chat(self, key, conversation, created):
        from conformance import library

        return library.exchange(self.ann, conversation, key, f"Which teapot, {key}?", "The blue one.", created=created)

    def setUp(self):
        super().setUp()
        self.save(self.chat("old", "C-old", self.BEFORE), self.chat("new-1", "C-new-1", self.AFTER),
                  self.chat("new-2", "C-new-2", self.AFTER))
        self.vectors_of_all(self.ann)
        self.assertLessEqual({"old", "new-1", "new-2"}, self.keys(self.ann))
        self.sent.clear()
        self.event_late = self.event("delete-vectors", self.ann, "conversation", occurredAt=self.ASKED)

    def deliver_what_was_sent(self):
        turns = 0
        while self.sent:
            turns += 1
            self.assertLess(turns, 50, "a list goes on and on")
            self.assertEqual([], self.deliver(self.sent.pop(0)[0]))

    def upserts(self):
        return [(message["itemKey"], message["parentKey"]) for message, _ in self.sent if message["event"] == "upsert"]

    def chats(self):
        return self.keys(self.ann) - {"MEM#1", "instruction", "part"}

    def test_newer_chats_get_their_vectors_back_and_the_others_do_not(self):
        words = self.words(self.ann)
        self.assertEqual([], self.deliver(self.event_late))
        self.assertEqual(set(), self.chats())
        self.assertEqual([("new-1", "C-new-1"), ("new-2", "C-new-2")], self.upserts())
        self.assertEqual({"upsert", "delete-vectors"}, {message["event"] for message, _ in self.sent})
        self.deliver_what_was_sent()
        self.vectors_of_all(self.ann)
        self.assertEqual({"new-1", "new-2"}, self.chats())
        self.assertEqual((words, *self.bens[:2]), (self.words(self.ann), *self.state(self.ben)[:2]))

    def test_without_consent_no_chat_is_embedded(self):
        self.preferences(self.ann, indexChats=False)
        self.assertEqual([], self.deliver(self.event_late))
        self.deliver_what_was_sent()
        self.vectors_of_all(self.ann)
        self.assertEqual((set(), []), (self.chats(), self.queued(self.ann)))

    def test_a_try_that_failed_is_made_up_for_by_the_next(self):
        broken = self.breaks("Query", self.source.tables.messages)
        self.assertEqual(["m0"], self.deliver(self.event_late))
        self.assertEqual((set(), []), (self.chats(), self.upserts()))
        del self.broken[broken]
        self.assertEqual([], self.deliver(self.event_late))
        self.deliver_what_was_sent()
        self.vectors_of_all(self.ann)
        self.assertEqual({"new-1", "new-2"}, self.chats())

    def test_a_long_list_goes_on_and_its_next_page_deletes_nothing(self):
        with mock.patch.multiple("services.index_reindex", ITEMS_PER_SECOND=1, PAGE_SECONDS=1):
            self.assertEqual([], self.deliver(self.event_late))
            self.assertEqual([("new-1", "C-new-1")], self.upserts())
            following, = [message for message, _ in self.sent if "after" in message]
            self.sent.remove(next(sent for sent in self.sent if sent[0] is following))
            self.deliver_what_was_sent()
            self.vectors_of_all(self.ann)
            self.assertEqual({"new-1"}, self.chats())
            self.assertEqual([], self.deliver(following))
            self.assertIn("new-1", self.chats())
            self.deliver_what_was_sent()
        self.vectors_of_all(self.ann)
        self.assertEqual({"new-1", "new-2"}, self.chats())

    def test_a_chat_whose_time_nobody_can_read_counts_as_an_old_one(self):
        self.store(self.chat("new-1", "C-new-1", "yesterday"))
        self.assertEqual([], self.deliver(self.event_late))
        self.assertEqual([("new-2", "C-new-2")], self.upserts())


class CustomerTest(DeletesCase):
    def delete(self, customer):
        self.forget_records(customer)
        return self.deliver(self.event("delete-customer", customer))

    def test_nothing_of_the_customer_is_left_and_all_of_the_others(self):
        self.work("sweep")
        bens = self.state(self.ben)
        self.assertEqual([], self.delete(self.ann))
        self.assertEqual(EMPTY, self.state(self.ann))
        self.assertEqual(bens, self.state(self.ben))
        self.assertEqual({None, "conversation", "memory", "instruction", "part"},
                         {message.get("kind") for message, _ in self.sent})
        self.assertEqual({LATER}, {delay for _, delay in self.sent})

        self.revive(self.ann, "conversation", "memory", "instruction", "part")
        self.assertEqual(6, len(self.vectors(self.ann)))
        self.second_pass()
        self.assertEqual([], self.vectors(self.ann))
        self.assertEqual(bens, self.state(self.ben))

    def test_vectors_left_on_the_platforms_cluster_go_too(self):
        kinds = ("conversation", "memory", "instruction", "part")
        self.platform_cluster(self.ann, self.ben)
        for customer in (self.ann, self.ben):
            self.revive(customer, *kinds, vectors=self.on_platform(customer))
        bens = self.state(self.ben)
        self.assertEqual(2 * 6, len(self.vectors(self.ann)))

        self.assertEqual([], self.delete(self.ann))
        self.assertEqual(EMPTY, self.state(self.ann))
        self.revive(self.ann, *kinds, vectors=self.on_platform(self.ann))
        self.assertEqual(6, len(self.vectors(self.ann)))
        self.second_pass()
        self.assertEqual([], self.vectors(self.ann))
        self.assertEqual(bens, self.state(self.ben))

    def test_a_cluster_that_is_away_keeps_the_event_and_not_the_words(self):
        self.away.add(self.host_of(self.ann))
        self.assertEqual(["m0"], self.delete(self.ann))
        self.assertEqual(([], []), (self.words(self.ann), self.queued(self.ann)))
        self.away.clear()
        self.assertEqual([], self.deliver(self.event("delete-customer", self.ann), tries=2))
        self.assertEqual(EMPTY, self.state(self.ann))

    def test_the_vendor_is_asked_until_it_holds_no_text_of_the_customer(self):
        account = self.vendors.accounts[self.key_of(self.ann)]
        self.work("sweep")
        running = [job for job, batch in account.batches.items() if batch["status"] == "validating"]
        self.assertEqual(1, len(running))
        self.assertTrue(account.files)

        self.assertEqual([], self.deliver(self.deleted_now(self.ann)))
        jobs, = [message for message, _ in self.sent if "kind" not in message]
        for minutes in self.rounds_of(jobs, self.clock()):
            self.assertIn("jobs", self.progress(self.ann)["open"])
            if minutes == 30:
                account.settle(running[0])
        self.assertEqual((30, {}), (minutes, account.files))
        self.assertNotIn("jobs", self.progress(self.ann)["open"])
        self.assertEqual(0, self.counted("index_events_total", operation="delete-customer", result="failed"))

    def test_the_vendor_is_asked_also_when_the_cluster_is_forgotten_already(self):
        account = self.vendors.accounts[self.key_of(self.ann)]
        self.work("sweep")
        self.dynamodb.delete_item(TableName="CustomerVectorDBConfig", Key={"customerId": {"S": self.ann}})
        self.assertEqual([], self.deliver(self.deleted_now(self.ann)))
        cancelled = [job_id for job_id, batch in account.batches.items() if batch["status"] == "cancelling"]
        self.assertEqual(1, len(cancelled), "the first pass asked already")
        jobs, = [message for message, _ in self.sent if "kind" not in message]
        for minutes in self.rounds_of(jobs, self.clock()):
            account.settle(cancelled[0])
        self.assertEqual((0, {}), (minutes, account.files))
        self.assertNotIn("jobs", self.progress(self.ann)["open"])

    def test_a_key_held_for_the_deletion_deletes_at_the_vendor_and_embeds_nothing(self):
        from conformance import library

        self.work("sweep")
        self.dynamodb.update_item(
            TableName="CustomerVendorApiKeys", Key={"customerId": {"S": self.ann}, "aiVendor": {"S": "VOYAGE"}},
            UpdateExpression="SET heldForDeletion = :yes", ExpressionAttributeValues={":yes": {"BOOL": True}})
        account = self.vendors.accounts[self.key_of(self.ann)]
        asked = len(account.requests)
        self.save(library.versioned(self.ann, "instruction", "late", "Shopping", "Compare the kettles."))
        self.assertIn("late", self.words(self.ann))
        self.assertNotIn("late", self.keys(self.ann))
        self.assertEqual(asked, len(account.requests))

        self.assertEqual([], self.deliver(self.deleted_now(self.ann)))
        self.assertTrue([job_id for job_id, batch in account.batches.items() if batch["status"] == "cancelling"])

    def test_without_the_key_nobody_can_ask_the_vendor(self):
        self.work("sweep")
        self.dynamodb.delete_item(TableName="CustomerVendorApiKeys",
                                  Key={"customerId": {"S": self.ann}, "aiVendor": {"S": "VOYAGE"}})
        self.assertEqual([], self.delete(self.ann))
        jobs, = [message for message, _ in self.sent if "kind" not in message]
        with self.assertLogs(level="WARNING") as logs:
            self.assertEqual([], self.deliver(jobs))
        self.assertIn("index_vendor_jobs_left code=key_missing jobs=1", "".join(logs.output))
        self.assertEqual(1, self.counted("index_vendor_jobs_left_total", code="key_missing"))
        self.assertNotIn("jobs", self.progress(self.ann).get("open", ()))

    def test_a_killed_deletion_is_finished_by_the_next_try(self):
        from pipeline_case import Killed, kill, once
        from services import index_rag

        self.forget_records(self.ann)
        for place, name in (("text", "remove_partition"), ("pending", "cancel_partition"), ("vectors", "delete")):
            once(getattr(index_rag.index(), place), name, kill)
            with self.assertRaises(Killed):
                self.deliver(self.event("delete-customer", self.ann))
            self.new_process()
        self.assertEqual([], self.deliver(self.event("delete-customer", self.ann), tries=4))
        self.assertEqual(EMPTY, self.state(self.ann))


class FormerVendorTest(DeletesCase):
    """Ann has moved from Voyage to OpenAI, where a job of hers runs, while one that nobody waits for is at Voyage."""

    def setUp(self):
        super().setUp()
        from conformance import library

        self.voyage = self.vendors.accounts[self.key_of(self.ann)]
        self.work("sweep")
        self.give_key(self.ann, "openai")
        self.preferences(self.ann, indexChats=True, embeddingModel="text-embedding-3-small")
        for job_id, batch in self.voyage.batches.items():
            if batch["status"] == "validating":
                self.voyage.finish(job_id)
        # Else the poll has it deleted.
        row = self.voyage_key()
        self.lose_the_voyage_key()
        self.work("poll")
        self.dynamodb.put_item(TableName="CustomerVendorApiKeys", Item=row)
        self.openai = self.vendors.accounts[self.key_of(self.ann, "openai")]
        self.save(library.memory(self.ann, "MEM#2", "Has a teapot too."))
        self.work("sweep")
        self.assertTrue(self.voyage.files)
        self.assertTrue(self.openai.files)
        self.forget_records(self.ann)
        self.source.delete("memory", {"customerId": self.ann, "memoryId": "MEM#2"})

    def delete(self):
        self.whole = self.deleted_now(self.ann)
        self.assertEqual([], self.deliver(self.whole))
        for job_id, batch in self.openai.batches.items():
            if batch["status"] == "cancelling":
                self.openai.settle(job_id)
        jobs, = [message for message, _ in self.sent if "kind" not in message]
        return jobs

    def voyage_key(self):
        return self.dynamodb.get_item(TableName="CustomerVendorApiKeys", Key={
            "customerId": {"S": self.ann}, "aiVendor": {"S": "VOYAGE"}})["Item"]

    def lose_the_voyage_key(self):
        self.dynamodb.delete_item(TableName="CustomerVendorApiKeys",
                                  Key={"customerId": {"S": self.ann}, "aiVendor": {"S": "VOYAGE"}})

    def test_every_vendor_deletes_its_jobs_with_a_key_of_its_own(self):
        self.assertEqual([], self.deliver(self.delete()))
        self.assertEqual(({}, {}), (self.voyage.files, self.openai.files))
        self.assertEqual(0, self.counted("index_vendor_jobs_left_total"))
        self.assertNotIn(self.key_of(self.ann, "openai"), self.vendors.saw(self.key_of(self.ann)))

    def test_a_job_whose_key_is_gone_holds_up_nothing(self):
        self.lose_the_voyage_key()
        self.assertEqual([], self.deliver(self.delete()))
        self.assertEqual({}, self.openai.files)
        self.assertTrue(self.voyage.files)
        self.assertEqual(1, self.counted("index_vendor_jobs_left_total", code="key_missing"))
        self.assertNotIn("jobs", self.progress(self.ann)["open"])

    def replace_the_voyage_key(self):
        """By one of another account, which does not have the job."""
        self.put("CustomerVendorApiKeys", customerId=self.ann, aiVendor="VOYAGE",
                 apiKey=sealed("another-account", customerId=self.ann, vendor="VOYAGE"))
        return self.vendors.open("voyage", "another-account", dims=1024)

    def test_a_key_that_is_refused_is_believed_after_an_hour_of_nothing_else(self):
        another = self.replace_the_voyage_key()
        for minutes in self.rounds_of(self.delete(), self.clock()):
            self.assertEqual(0, self.counted("index_vendor_jobs_left_total"))
            self.assertIn("jobs", self.progress(self.ann)["open"])
            # The vendor's own failure, for one round.
            another._script = [TimeoutError()] * 99 if minutes == 30 else []
        self.assertEqual({}, self.openai.files)
        self.assertTrue(self.voyage.files)
        self.assertGreater(minutes, 75, "the hour began again")
        self.assertLess(minutes, 180)
        self.assertEqual(1, self.counted("index_vendor_jobs_left_total", code="key_missing"))
        self.assertNotIn("jobs", self.progress(self.ann)["open"])
        self.assertEqual(0, self.counted("index_events_total", result="failed"))

    def test_a_key_that_is_good_again_within_the_hour_is_used(self):
        row = self.voyage_key()
        self.replace_the_voyage_key()
        for minutes in self.rounds_of(self.delete(), self.clock()):
            if minutes == 30:
                self.dynamodb.put_item(TableName="CustomerVendorApiKeys", Item=row)
                self.new_process()
        self.assertEqual((30, {}), (minutes, self.voyage.files))
        self.assertEqual(0, self.counted("index_vendor_jobs_left_total"))
        self.assertNotIn("jobs", self.progress(self.ann)["open"])

    def test_a_vendor_that_deletes_nothing_is_asked_until_its_own_limit_and_raises_no_alarm(self):
        answers = self.voyage.request

        def request(vendor, method, path, **rest):
            if method == "DELETE":
                raise TimeoutError()
            return answers(vendor, method, path, **rest)

        self.voyage.request = request
        clock = self.clock()
        rounds = sum(1 for _ in self.rounds_of(self.delete(), clock))
        self.assertAlmostEqual(24 * 4, rounds, delta=2)
        for day in range(2, 40):
            # The proxy sends an open deletion again once a day.
            clock.on += 24 * 3600
            if day == 20:
                # It would be gone at about the time the vendor's limit ends.
                self.dynamodb.delete_item(TableName="embedding-queue", Key={
                    "pk": {"S": f"deletion#{self.ann}"}, "sk": {"S": "deletion"}})
            self.sent.clear()
            self.assertEqual([], self.deliver(self.whole))
            again, self.sent[:] = [message for message, _ in self.sent], []
            self.assertEqual([], self.deliver(*again))
            self.assertEqual([], self.sent, "it is asked once for each sending")
            if "open" not in self.progress(self.ann):
                break
        self.assertIn(day, (30, 31))
        self.assertEqual(0, self.counted("index_events_total", result="failed"))

    def test_a_key_that_cannot_be_read_now_is_not_one_that_is_gone(self):
        row = self.voyage_key()
        self.put("CustomerVendorApiKeys", customerId=self.ann, aiVendor="VOYAGE", apiKey="bm90IGEgc2VjcmV0")
        self.new_process()
        jobs = self.delete()
        self.assertEqual([], self.words(self.ann))
        # Nobody is told, and no message is given up: the deletion asks again.
        self.sent.clear()
        self.assertEqual([], self.deliver(jobs))
        self.assertEqual([(jobs, LATER)], self.sent)
        self.assertIn("jobs", self.progress(self.ann)["open"])
        self.dynamodb.put_item(TableName="CustomerVendorApiKeys", Item=row)
        self.new_process()
        now = time.time
        with mock.patch.object(time, "time", lambda: now() + 3600):
            self.assertEqual([], self.deliver(jobs, tries=2))
        self.assertEqual({}, self.voyage.files)

    def test_the_key_is_used_also_when_the_model_chosen_now_is_not_known(self):
        self.preferences(self.ann, indexChats=True, embeddingModel="voyage-9")
        self.assertEqual([], self.deliver(self.delete()))
        self.assertEqual(({}, {}), (self.voyage.files, self.openai.files))


class ProgressTest(DeletesCase):
    """The row that tells the proxy when it may forget the customer's keys and their cluster."""
    KINDS = {"conversation", "memory", "instruction", "part"}

    def open(self, customer):
        return set(self.progress(customer).get("open", ()))

    def delete(self, customer, at="2026-12-27T17:00:00Z", tries=1):
        return self.deliver(self.event("delete-customer", customer, occurredAt=at), tries=tries)

    def test_each_part_that_ends_is_taken_off_and_none_left_is_the_end(self):
        self.assertEqual({}, self.progress(self.ann))
        self.forget_records(self.ann)
        self.assertEqual([], self.delete(self.ann))
        row = self.progress(self.ann)
        self.assertEqual({"pk", "sk", "occurredAt", "open", "sentAt", "expiresAt", "queue", "turn"}, set(row))
        self.assertEqual("2026-12-27T17:00:00.000000Z", row["occurredAt"])
        self.assertAlmostEqual(time.time() + 30 * 24 * 3600, int(row["expiresAt"]), delta=60)

        self.end_jobs_at_the_vendor(self.ann)
        left = {"jobs", *self.KINDS}
        self.assertEqual(left, self.open(self.ann))
        for message, _ in self.sent:
            self.assertEqual([], self.deliver(message))
            left.remove(message.get("kind", "jobs"))
            self.assertEqual(left, self.open(self.ann))
        self.assertNotIn("open", self.progress(self.ann))
        self.assertEqual({}, self.progress(self.ben))

    def test_a_cluster_that_is_away_holds_up_neither_the_vendor_nor_the_second_pass(self):
        self.work("sweep")
        account = self.vendors.accounts[self.key_of(self.ann)]
        self.assertTrue(account.files)
        for job_id, batch in account.batches.items():
            if batch["status"] == "validating":
                account.finish(job_id)
        self.forget_records(self.ann)
        self.away.add(self.host_of(self.ann))
        for tries in (1, 2, 3):
            self.assertEqual(["m0"], self.delete(self.ann, tries=tries))
        self.assertEqual([LATER] * 5, [delay for _, delay in self.sent], "sent once, by the first try")
        due = [message for message, _ in self.sent]
        self.assertEqual([f"m{n}" for n in range(5)], self.deliver(*due))
        self.assertEqual({}, account.files)
        self.assertEqual({"deletion", "jobs", *self.KINDS}, self.open(self.ann))

        self.away.clear()
        self.assertEqual([], self.deliver(*[message for message in due if "kind" in message], tries=2))
        jobs, = [message for message in due if "kind" not in message]
        self.assertEqual(["m0"], self.deliver(jobs, tries=2), "the first pass may still leave a job to delete")
        self.assertEqual({"deletion", "jobs"}, self.open(self.ann))
        self.assertEqual([], self.delete(self.ann, tries=4))
        self.assertEqual([], self.deliver(jobs, tries=3))
        self.assertEqual((set(), EMPTY), (self.open(self.ann), self.state(self.ann)))

    def test_a_try_that_is_killed_before_the_last_send_sends_all_of_them_again(self):
        from pipeline_case import Killed
        from services import index_progress

        self.forget_records(self.ann)
        with mock.patch.object(index_progress, "second_pass_sent", side_effect=Killed), self.assertRaises(Killed):
            self.delete(self.ann)
        self.assertEqual(self.KINDS | {"deletion", "jobs"}, self.open(self.ann))
        self.sent.clear()
        self.new_process()
        self.assertEqual([], self.delete(self.ann, tries=2))
        self.assertEqual(5, len(self.sent))
        self.end_jobs_at_the_vendor(self.ann)
        self.assertEqual([], self.second_pass())
        self.assertEqual((set(), EMPTY), (self.open(self.ann), self.state(self.ann)))

    def test_sent_again_a_day_later_it_goes_on_with_what_is_open(self):
        self.forget_records(self.ann)
        self.delete(self.ann)
        lost, self.sent[:] = [message for message, _ in self.sent], []
        self.end_jobs_at_the_vendor(self.ann)
        done = [message for message in lost if message.get("kind") == "part"]
        self.assertEqual([], self.deliver(*done))

        clock = self.clock()
        for hours, sent in ((11, []), (2, ["conversation", "instruction", "jobs", "memory"]), (1, [])):
            clock.on += hours * 3600
            self.sent.clear()
            self.assertEqual([], self.delete(self.ann))
            self.assertEqual(sent, sorted(message.get("kind", "jobs") for message, _ in self.sent), hours)
            if sent:
                again = [message for message, _ in self.sent]
        self.assertEqual([], self.deliver(*again))
        self.assertEqual((set(), EMPTY), (self.open(self.ann), self.state(self.ann)))
        clock.on += 48 * 3600
        self.assertEqual([], self.delete(self.ann))
        self.assertEqual([], self.sent, "nothing is open")

    def test_a_deletion_that_is_open_and_not_sent_again_for_two_days_is_counted(self):
        def unattended() -> float:
            self.metrics.written.clear()
            self.work("sweep")
            return self.counted("index_deletions_unattended_total")

        # Those of the tests before.
        for row in self.dynamodb.scan(TableName="embedding-queue")["Items"]:
            if row["pk"]["S"].startswith("deletion#"):
                self.dynamodb.delete_item(TableName="embedding-queue", Key={"pk": row["pk"], "sk": row["sk"]})
        clock = self.clock()
        for customer in (self.ann, self.ben):
            self.forget_records(customer)
            self.assertEqual([], self.delete(customer))
        jobs = [message for message, _ in self.sent if message["customerId"] == self.ann]
        self.assertEqual(0, unattended())
        clock.on += 47 * 3600
        self.assertEqual(0, unattended())
        self.assertEqual([], self.delete(self.ben))
        clock.on += 2 * 3600
        self.assertEqual(1, unattended(), "the other one was sent again")
        clock.on += 48 * 3600
        self.assertEqual(2, unattended())

        self.end_jobs_at_the_vendor(self.ann)
        self.assertEqual([], self.deliver(*jobs))
        self.assertNotIn("open", self.progress(self.ann))
        self.assertEqual(1, unattended(), "a deletion that is done needs nobody")

    def test_an_answer_of_every_unattended_deletion_is_read_to_its_end(self):
        from services import index_progress

        pages = iter([{"Count": 2, "LastEvaluatedKey": {"pk": {"S": "deletion#CU-1"}}}, {"Count": 0, "LastEvaluatedKey": {
            "pk": {"S": "deletion#CU-2"}}}, {"Count": 3}])
        asked = []

        def query(**request):
            asked.append(request.get("ExclusiveStartKey"))
            return next(pages)

        with mock.patch.object(index_progress, "dynamodb", lambda: mock.Mock(query=query)):
            self.assertEqual(5, index_progress.unattended(time.time()))
        self.assertEqual([None, {"pk": {"S": "deletion#CU-1"}}, {"pk": {"S": "deletion#CU-2"}}], asked)

    def test_sent_again_after_its_row_has_expired_it_begins_anew_and_ends(self):
        self.forget_records(self.ann)
        self.away.add(self.host_of(self.ann))
        self.assertEqual(["m0"], self.delete(self.ann))
        self.sent.clear()
        self.end_jobs_at_the_vendor(self.ann)
        for left_over in (True, False):
            with self.subTest(left_over=left_over):
                self.dynamodb.delete_item(TableName="embedding-queue", Key={
                    "pk": {"S": f"deletion#{self.ann}"}, "sk": {"S": "deletion"}})
                self.away.clear()
                self.new_process()
                self.assertEqual([], self.delete(self.ann))
                self.assertEqual({"jobs", *self.KINDS}, self.open(self.ann))
                self.assertEqual([], self.second_pass())
                self.assertEqual((set(), EMPTY), (self.open(self.ann), self.state(self.ann)))
                # The proxy forgets these once nothing is open.
                for table, key in (("CustomerVendorApiKeys", {"aiVendor": {"S": "VOYAGE"}}), ("CustomerVectorDBConfig", {})):
                    self.dynamodb.delete_item(TableName=table, Key={"customerId": {"S": self.ann}, **key})
        self.assertEqual(self.bens, self.state(self.ben))

    def test_a_time_is_the_same_to_the_microsecond(self):
        """What the proxy looks for in the row of the deletion it sent."""
        self.forget_records(self.ann)
        for sent, kept in (("2026-12-27T17:00:00Z", "2026-12-27T17:00:00.000000Z"),
                           ("2026-12-27T17:00:00.5Z", "2026-12-27T17:00:00.500000Z"),
                           ("2026-12-27T17:00:00.500000999Z", "2026-12-27T17:00:00.500000Z"),
                           ("2026-12-27T17:00:00.999999999Z", "2026-12-27T17:00:00.999999Z")):
            self.assertEqual([], self.delete(self.ann, sent))
            self.assertEqual(kept, self.progress(self.ann)["occurredAt"])

    def test_of_two_deletions_the_later_one_counts(self):
        early, late = "2026-12-27T17:00:00Z", "2026-12-27T19:15:00+02:00"
        self.forget_records(self.ann)
        self.assertEqual([], self.delete(self.ann, early))
        earlier, self.sent[:] = [message for message, _ in self.sent], []
        self.assertEqual([], self.delete(self.ann, late))
        later, self.sent[:] = [message for message, _ in self.sent], []
        self.assertEqual("2026-12-27T17:15:00.000000Z", self.progress(self.ann)["occurredAt"])
        self.end_jobs_at_the_vendor(self.ann)

        self.assertEqual([], self.deliver(*earlier))
        self.assertEqual({"jobs", *self.KINDS}, self.open(self.ann), "the earlier one's parts are not the later one's")
        self.assertEqual([], self.delete(self.ann, early))
        self.assertEqual(([], {"jobs", *self.KINDS}), (self.sent, self.open(self.ann)))
        self.assertEqual([], self.deliver(*later))
        self.assertEqual(set(), self.open(self.ann))

    def test_a_kind_is_open_until_its_last_page(self):
        from handlers import index_events_lambda
        from services import index_actions, index_deletes
        from services.index_events import parse

        self.forget_records(self.ann)
        self.delete(self.ann)
        self.revive(self.ann, "conversation")
        pages = [message for message, _ in self.sent if message.get("kind") == "conversation"]
        self.sent.clear()
        with mock.patch.object(index_deletes, "PAGE", 1):
            while pages:
                self.assertIn("conversation", self.open(self.ann))
                index_actions.act(parse(json.dumps(pages.pop())), index_events_lambda._send, deadline=time.time() + 20)
                pages, self.sent[:] = [message for message, _ in self.sent], []
        self.assertNotIn("conversation", self.open(self.ann))
        self.assertEqual([], self.vectors(self.ann))

    def without_a_conversation(self, *keys):
        """Vectors that name none."""
        from encoding_library.core.index.vectors import VectorRow
        from services import index_rag

        rag = index_rag.index()
        rag.vectors.upsert(self.ann, "conversation", rag.spec("voyage/voyage-4-large"), [
            VectorRow(key, 0, [1.0] + [0.0] * 1023, version=1, text="left over") for key in keys])

    def test_what_a_page_left_keeps_the_deletion_open_after_the_last_one(self):
        from services import index_deletes, index_rag

        self.forget_records(self.ann)
        self.delete(self.ann)
        self.without_a_conversation("a")
        self.revive(self.ann, "first", "other")
        event, = [message for message, _ in self.sent if message.get("kind") == "conversation"]

        def to_the_end():
            """The event, a page to a run, and what it sends itself; which of them failed."""
            pages, failed = [event], []
            with mock.patch.object(index_deletes, "PAGE", 1), mock.patch.object(index_deletes, "PAGE_SECONDS", 1e6):
                while pages:
                    message = pages.pop()
                    self.sent.clear()
                    if self.deliver(message):
                        failed.append(message)
                    pages += [following for following, _ in self.sent]
            return failed

        left, = to_the_end()
        self.assertEqual("vectors:", left["after"])
        self.assertEqual({"a"}, self.keys(self.ann), "what lies behind it is removed all the same")
        self.assertIn("conversation", self.open(self.ann))

        index_rag.index().vectors.delete(self.ann, "conversation", keys=["a"])
        event = left
        self.assertEqual([], to_the_end())
        self.assertNotIn("conversation", self.open(self.ann), "the event that failed closes it, when it is redriven")

    def test_vectors_that_name_no_conversation_keep_the_deletion_open(self):
        self.forget_records(self.ann)
        self.delete(self.ann)
        self.end_jobs_at_the_vendor(self.ann)
        self.without_a_conversation("nowhere")
        with self.assertLogs(level="WARNING") as logs:
            self.assertEqual(1, len(self.second_pass()))
        self.assertIn("code=items_without_parent", "".join(logs.output))
        self.assertEqual({"conversation"}, self.open(self.ann))

    def test_what_waits_for_the_first_pass_dies_of_no_cause_of_ours(self):
        self.forget_records(self.ann)
        self.away.add(self.host_of(self.ann))
        self.delete(self.ann)
        self.end_jobs_at_the_vendor(self.ann)
        jobs, = [message for message, _ in self.sent if "kind" not in message]
        with self.assertLogs(level="WARNING") as logs:
            self.assertEqual(["m0"], self.deliver(jobs, tries=5))
        self.assertIn("code=deletion_open", "".join(logs.output))
        self.assertEqual(["m0"], self.delete(self.ann, tries=5))
        self.assertEqual((2, 0), tuple(self.counted("index_events_dead_total", source=source) for source in ("customer", "service")))

    def test_a_row_that_cannot_be_written_deletes_nothing(self):
        before = self.state(self.ann)
        for operation in ("GetItem", "PutItem"):
            broken = self.breaks(operation, "embedding-queue")
            self.assertEqual(["m0"], self.delete(self.ann))
            del self.broken[broken]
        self.assertEqual((before, [], {}), (self.state(self.ann), self.sent, self.progress(self.ann)))

    def test_a_deletion_is_counted_once_when_it_ends(self):
        self.forget_records(self.ann)
        self.away.add(self.host_of(self.ann))
        self.delete(self.ann)
        self.assertEqual(0, self.counted("rag_partition_deleted_total"))
        self.away.clear()
        self.delete(self.ann, tries=2)
        self.delete(self.ann, tries=3)
        self.second_pass()
        self.assertEqual(1, self.counted("rag_partition_deleted_total"))
        self.delete(self.ben)
        self.assertEqual(2, self.counted("rag_partition_deleted_total"))


class ClustersCase(DeletesCase):
    """A customer can have a cluster of their own, one of the platform's, or both."""
    ITEMS = {"first", "second", "other", "MEM#1", "instruction", "part"}
    # What a row may say, by the clusters it names.
    ROWS = {("own",): (True, "sealed"), ("platform",): ("platform",), ("platform", "own"): (True, "sealed")}

    def someone(self, clusters, row):
        """A customer whose items have their words, and vectors in each of the clusters; and no record any more."""
        customer = self.customer(key=False, cluster=row, index_chats=False)
        self.save(*self.items(customer))
        if "platform" in clusters:
            self.platform_cluster(customer)
        self.vectors_in(customer, clusters)
        self.forget_records(customer)
        return customer

    def vectors_in(self, customer, clusters, items=ITEMS):
        for cluster in clusters:
            self.revive(customer, *items, vectors=self.on_platform(customer) if cluster == "platform" else None)

    def left(self, customer, cluster) -> set:
        """The items with vectors in one cluster."""
        host = {"own": self.host_of(customer), "platform": PLATFORM_HOST}[cluster]
        rows = {where: found for where, found in self.clusters.items() if host in where[0]}
        with mock.patch.object(self, "clusters", rows):
            return self.keys(customer)

    def deletions(self, customer, **run):
        """Each deletion and the items it is about."""
        chats = {"first", "second", "other"}
        yield self.event("delete", customer, "memory", "MEM#1", **run), {"MEM#1"}
        yield self.event("delete", customer, "conversation", "other", "C-2", **run), {"other"}
        yield self.event("delete", customer, "conversation", parent="C-1", **run), {"first", "second"}
        yield self.event("delete-vectors", customer, "conversation", **run), chats
        if not run:
            yield self.event("delete-customer", customer), self.ITEMS
            return
        for kind in ("conversation", "memory", "instruction", "part"):
            yield (self.event("delete-customer", customer, kind, **run),
                   {entry.key for entry in self.items(customer) if entry.kind == kind})


class ClustersTest(ClustersCase):
    """A deletion is done when no cluster was missed."""

    def cases(self):
        for clusters, rows in self.ROWS.items():
            for row in rows:
                yield clusters, row

    def test_every_deletion_clears_every_cluster(self):
        for clusters, row in self.cases():
            customer = self.someone(clusters, row)
            for run in ({}, {"pass": 2}):
                for message, items in self.deletions(customer, **run):
                    with self.subTest(clusters=clusters, row=row, message=message):
                        self.vectors_in(customer, clusters, items)
                        for cluster in clusters:
                            self.assertLessEqual(items, self.left(customer, cluster))
                        self.assertEqual([], self.deliver(message))
                        for cluster in clusters:
                            self.assertEqual(set(), items & self.left(customer, cluster))
        self.assertEqual(self.bens, self.state(self.ben))

    def test_one_that_is_away_is_never_taken_for_cleared_and_the_other_one_is(self):
        for clusters, row in self.cases():
            for away in clusters:
                for number in range(5):
                    customer = self.someone(clusters, row)
                    message, items = list(self.deletions(customer))[number]
                    with self.subTest(clusters=clusters, row=row, away=away, message=message):
                        self.away.add({"own": self.host_of(customer), "platform": PLATFORM_HOST}[away])
                        self.assertEqual(["m0"], self.deliver(message))
                        self.assertLessEqual(items, self.left(customer, away))
                        for other in set(clusters) - {away}:
                            self.assertEqual(self.ITEMS - items, self.left(customer, other))
                        self.assertEqual(["m0"], self.deliver(message, tries=2))
                        self.away.clear()
                        self.assertEqual([], self.deliver(message, tries=3))
                        for cluster in clusters:
                            self.assertEqual(self.ITEMS - items, self.left(customer, cluster))
        self.assertEqual(self.bens, self.state(self.ben))

    def test_the_second_pass_waits_for_one_that_is_away(self):
        for clusters, row in self.cases():
            customer = self.someone(clusters, row)
            self.deliver(self.event("delete-customer", customer))
            for away in clusters:
                for message, items in self.deletions(customer, **{"pass": 2}):
                    with self.subTest(clusters=clusters, row=row, away=away, message=message):
                        self.vectors_in(customer, clusters, items)
                        self.away.add({"own": self.host_of(customer), "platform": PLATFORM_HOST}[away])
                        self.assertEqual(["m0"], self.deliver(message))
                        self.away.clear()
                        self.assertEqual([], self.deliver(message, tries=2))
                        for cluster in clusters:
                            self.assertEqual(set(), items & self.left(customer, cluster))

    def test_one_that_is_gone_for_good_is_waived_by_taking_it_out_of_the_row(self):
        clock = self.clock()
        for clusters in (("own",), ("platform", "own")):
            with self.subTest(clusters):
                customer = self.someone(clusters, True)
                event = self.event("delete-customer", customer)
                self.away.add(self.host_of(customer))
                self.assertEqual(["m0"], self.deliver(event, tries=5))
                self.assertIn("open", self.progress(customer))

                row = {"TableName": "CustomerVectorDBConfig", "Key": {"customerId": {"S": customer}}}
                if "platform" in clusters:
                    self.dynamodb.update_item(**row, UpdateExpression="REMOVE endpoint, #t", ExpressionAttributeNames={"#t": "token"})
                else:
                    self.dynamodb.delete_item(**row)
                self.new_process()
                clock.on += 24 * 3600
                self.sent.clear()
                self.assertEqual([], self.deliver(event))
                self.revive(customer, "memory", vectors=self.on_platform(customer) if "platform" in clusters else mock.Mock())
                self.assertEqual([], self.second_pass())
                self.assertNotIn("open", self.progress(customer))
                self.assertEqual(self.ITEMS, self.left(customer, "own"))
                if "platform" in clusters:
                    self.assertEqual(set(), self.left(customer, "platform"))

    def test_a_connection_that_is_not_whole_keeps_every_deletion(self):
        customer = self.someone(("platform", "own"), True)
        self.dynamodb.update_item(TableName="CustomerVectorDBConfig", Key={"customerId": {"S": customer}},
                                  UpdateExpression="REMOVE #t", ExpressionAttributeNames={"#t": "token"})
        for message, items in self.deletions(customer):
            with self.subTest(message=message), self.assertLogs(level="WARNING") as logs:
                self.assertEqual(["m0"], self.deliver(message))
                self.assertIn("code=vector_db_unusable", "".join(logs.output))
                self.assertNotIn(customer, "".join(logs.output))
                self.assertEqual(set(), items & self.left(customer, "platform"))
        self.assertEqual(self.ITEMS, self.left(customer, "own"))


class ManyCollectionsTest(ClustersCase):
    """A customer who has used four models: on each of two clusters the three collections by size, and the sixteen of
    before those."""
    MODELS = ("voyage/voyage-4-large", "voyage/voyage-4", "openai/text-embedding-3-small", "openai/text-embedding-3-large")

    def setUp(self):
        import engine_rows
        from encoding_library.core.index.vectors import VectorRow
        from services import index_rag

        super().setUp()
        self.customer_of_all = self.someone(("platform", "own"), True)
        rag = index_rag.index()
        for vectors in (rag.vectors, self.on_platform(self.customer_of_all)):
            for spec in map(rag.spec, self.MODELS):
                for entry in self.items(self.customer_of_all):
                    vectors.upsert(self.customer_of_all, entry.kind, spec, [VectorRow(
                        entry.key, 0, [1.0] + [0.0] * (spec.dims - 1), version=1, text="old", parent=entry.parent)])
        clusters = [cluster for host, cluster in self.clusters.items()
                    if self.host_of(self.customer_of_all) in host[0] or PLATFORM_HOST in host[0]]
        for cluster, spec, entry in itertools.product(clusters, map(rag.spec, self.MODELS), self.items(self.customer_of_all)):
            name = engine_rows.lambda_write(cluster, entry.kind, spec.name, spec.dims, engine_rows.lambda_rows(
                entry.kind, entry.key, [("old", [1.0] + [0.0] * (spec.dims - 1))], customer_id=self.customer_of_all, title="",
                client="", created_at="", parent=entry.parent or "", version=1), vendor=spec.vendor)
            earlier = name.replace("instructions_", "parts_")
            if not cluster.has_collection(earlier):
                schema, index_params = engine_rows.lambda_collection(cluster, "part", spec.dims)
                cluster.create_collection(earlier, schema=schema, index_params=index_params)
        self.assertEqual(2 * (3 + 16), sum(len(cluster.list_collections()) for cluster in clusters))

    def test_no_event_outlasts_the_lambda(self):
        from handlers.index_events_lambda import SPARE_SECONDS

        clock = self.clock()
        for seconds, answers in ((9.0, math.inf), (1.0, 15), (0.0, 0)):
            self.slow = lambda client, seconds=seconds, answers=answers: Slow(client, clock, seconds, answers)
            for run in ({}, {"pass": 2}):
                for message, _ in self.deletions(self.customer_of_all, **run):
                    with self.subTest(seconds=seconds, answers=answers, message=message):
                        limit = time.time() + 175
                        self.deliver(message, seconds=175)
                        # A request that began before the deadline may take its ten seconds after it.
                        self.assertGreater(limit - time.time(), SPARE_SECONDS - 15)

    def test_a_cluster_that_answers_in_a_second_is_cleared_at_once(self):
        clock = self.clock()
        self.slow = lambda client: Slow(client, clock, 1.0)
        self.assertEqual([], self.deliver(self.event("delete-customer", self.customer_of_all)))
        self.slow = None
        self.assertEqual([], self.vectors(self.customer_of_all))
        self.assertGreater(clock.on, 32)


class OthersTest(DeletesCase):
    def test_no_deletion_reaches_another_customer(self):
        """Events of one customer that name the items of another."""
        stranger = self.customer()
        self.forget_records(self.ann)
        before = self.state(self.ann)
        for second in ({}, {"pass": 2}):
            self.assertEqual([], self.deliver(
                *(self.event("delete", stranger, entry.kind, entry.key, entry.parent, **second) for entry in self.items(self.ann)),
                self.event("delete", stranger, "conversation", parent="C-1", **second),
                self.event("delete-vectors", stranger, "conversation", **second),
                self.event("delete-customer", stranger, **second)))
        self.second_pass()
        self.assertEqual(before, self.state(self.ann))
        self.assertEqual(self.bens, self.state(self.ben))
