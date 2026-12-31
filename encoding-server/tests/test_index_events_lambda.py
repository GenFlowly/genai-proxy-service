import json
import logging
import os
import signal
import time
import unittest
from pathlib import Path
from unittest import mock

from tests.index_env import needs_index_packages
from tests.index_stack import PARAMETER, PLATFORM_HOST, IndexCase, sealed

BATCH = {"conversation": "answer", "memory": "MEM#1"}
AT_ONCE = {"instruction": "instruction", "part": "part"}
KEYS = sorted((*BATCH.values(), *AT_ONCE.values()))


def one_of_each(customer, word="kettle"):
    """An item of every kind, named as in KEYS, with `word` in its text."""
    from conformance import library

    return [
        library.exchange(customer, "C-1", "answer", f"Which {word} is best?", "The copper one."),
        library.memory(customer, "MEM#1", f"Has a {word} of copper."),
        library.versioned(customer, "instruction", "instruction", "Shopping", f"Always compare the {word}.", versions=2),
        library.versioned(customer, "part", "part", "Tone", f"Speak of the {word} kindly."),
    ]


class SavesTest(IndexCase):
    def test_every_kind_is_found_by_its_words_at_once(self):
        customer = self.customer()
        self.save(*one_of_each(customer))

        self.assertEqual(KEYS, self.words(customer, "kettle"))
        self.assertEqual([(kind, key, "pending") for kind, key in BATCH.items()], self.queued(customer))
        self.assertEqual([("instruction of voyage-4", "instruction"), ("part of voyage-4", "part")],
                         self.vectors(customer))

    def test_the_model_is_the_customers_own_choice(self):
        customer = self.customer(vendor="openai")
        self.save(*one_of_each(customer))
        self.assertEqual({"instruction of openai/text-embedding-3-small", "part of openai/text-embedding-3-small"},
                         {label for label, _ in self.vectors(customer)})

    def test_the_same_event_twice_changes_nothing(self):
        customer = self.customer()
        entries = one_of_each(customer)
        self.save(*entries, *entries)
        self.save(*entries)
        self.assertEqual(KEYS, self.words(customer, "kettle"))
        self.assertEqual(2, len(self.queued(customer)))
        self.assertEqual(2, len(self.vectors(customer)))

    def test_a_category_or_a_tag_that_changes_without_a_new_version_is_indexed(self):
        from conformance import library

        customer = self.customer()
        account = self.vendors.accounts[self.key_of(customer)]

        def saved(**fields):
            self.save(library.versioned(customer, "instruction", "I-1", "Shopping", "Compare them.", **fields))
            return "".join(account.requests[-1]["json"]["input"]), len(account.requests)

        saved(category="Kitchen", tags=["copper"])
        text, requests = saved(category="Garden", tags=["copper"])
        self.assertIn("Garden", text)
        self.assertEqual(2, requests)
        text, requests = saved(category="Garden", tags=["enamel"])
        self.assertIn("enamel", text)
        self.assertEqual(3, requests)
        self.assertEqual((["I-1"], []), (self.words(customer, "Garden", "enamel"), self.words(customer, "copper")))
        self.assertEqual(3, saved(category="Garden", tags=["enamel"])[1], "nothing has changed")

    def test_an_item_whose_record_is_gone_leaves_the_index(self):
        customer = self.customer()
        entries = one_of_each(customer)
        self.save(*entries)
        self.forget(*entries)
        self.assertEqual([], self.deliver(*map(self.upsert, entries)))
        self.assertEqual(([], [], []), (self.words(customer), self.queued(customer), self.vectors(customer)))

    def test_a_read_that_fails_is_not_a_deletion(self):
        customer = self.customer()
        entries = one_of_each(customer)
        self.save(*entries)
        outage = [self.breaks(operation, table) for operation in ("GetItem", "Query") for table in (
            self.source.tables.conversations, self.source.tables.memories,
            self.source.tables.instructions, self.source.tables.parts)]

        self.assertEqual([f"m{n}" for n in range(4)], self.deliver(*map(self.upsert, entries)))
        self.assertEqual(KEYS, self.words(customer, "kettle"))
        self.assertEqual([("r0", 60), ("r1", 60)], self.waits[:2])
        for where in outage:
            del self.broken[where]
        self.assertEqual([], self.deliver(*map(self.upsert, entries), tries=2))

    def test_an_item_too_long_is_not_tried_again_and_keeps_its_words(self):
        from conformance import library

        customer = self.customer()
        self.save(library.memory(customer, "MEM#1", "A kettle."))
        with mock.patch.dict(os.environ, RAG_MAX_DOCUMENT_CHARS="20"):
            self.new_process()
            self.store(library.memory(customer, "MEM#1", "A kettle and a toaster.", version=2))
            self.assertEqual([], self.deliver(self.event("upsert", customer, "memory", "MEM#1")))
        self.assertEqual(([], ["MEM#1"]), (self.words(customer, "toaster"), self.words(customer, "kettle")))


class ConsentTest(IndexCase):
    """"Search my chats by meaning": without a stored yes no word of a chat leaves for a vendor."""

    def chat(self, customer):
        return one_of_each(customer)[0]

    def test_without_a_yes_the_words_are_written_and_nothing_is_sent(self):
        for index_chats in (False, None):
            with self.subTest(index_chats=index_chats):
                customer = self.customer(index_chats=index_chats)
                self.save(*one_of_each(customer))
                self.assertIn("answer", self.words(customer, "kettle"))
                self.assertEqual([("memory", "MEM#1", "pending")], self.queued(customer))
                self.work("sweep")
                self.assertNotIn("copper one", self.vendors.saw(self.key_of(customer)))
                self.assertIn("of copper", self.vendors.saw(self.key_of(customer)))

    def test_with_a_yes_the_chat_is_sent(self):
        customer = self.customer(index_chats=True)
        self.save(self.chat(customer))
        self.work("sweep")
        self.assertIn("copper one", self.vendors.saw(self.key_of(customer)))

    def test_a_setting_that_cannot_be_read_is_no_yes(self):
        outage, customer = "outage", self.customer(index_chats=True)
        damaged = self.customer()
        self.preferences(damaged, indexChats="yes")
        for case, whose in ((outage, customer), ("damaged", damaged)):
            with self.subTest(case=case):
                broken = self.breaks("GetItem", "CustomerPreferences") if case == outage else None
                self.save(self.chat(whose))
                self.assertEqual(["answer"], self.words(whose, "kettle"))
                self.assertEqual([("conversation", "answer", "pending")], self.queued(whose))
                self.work("sweep")
                self.assertEqual([], self.vendors.accounts[self.key_of(whose)].requests)
                self.broken.pop(broken, None)
        self.work("sweep")
        self.assertIn("copper one", self.vendors.saw(self.key_of(customer)))
        self.assertEqual([], self.vendors.accounts[self.key_of(damaged)].requests)

    def test_a_no_given_while_the_chat_waits_counts(self):
        customer = self.customer(index_chats=True)
        self.save(self.chat(customer))
        self.preferences(customer, indexChats=False)
        self.work("sweep")
        self.assertEqual([], self.vendors.accounts[self.key_of(customer)].requests)
        self.assertEqual(["answer"], self.words(customer, "kettle"))


class CustomersWithoutTest(IndexCase):
    def test_without_a_key_or_a_cluster_there_are_words_only(self):
        for missing in ("key", "cluster"):
            with self.subTest(missing=missing):
                customer = self.customer(**{missing: False})
                self.save(*one_of_each(customer))
                self.assertEqual(4, len(self.words(customer, "kettle")))
                self.assertEqual(([], []), (self.queued(customer), self.vectors(customer)))

    def test_a_key_that_cannot_be_read_now_delays_the_vectors_only(self):
        customer = self.customer()
        broken = self.breaks("Decrypt", service="kms")
        self.save(*one_of_each(customer))
        self.assertEqual(4, len(self.words(customer, "kettle")))
        self.assertEqual(4, len(self.queued(customer)))
        del self.broken[broken]
        self.work("embed")
        self.assertEqual(["instruction", "part"], sorted(key for _, key in self.vectors(customer)))

    def test_a_model_chosen_while_an_item_is_embedded_embeds_it_again(self):
        from pipeline_case import once
        from services import index_rag

        customer = self.customer()
        self.give_key(customer, "openai")

        def choose():
            # The customer, not the Lambda.
            running, self.running = self.running, None
            self.preferences(customer, indexChats=True, embeddingModel="text-embedding-3-small")
            self.running = running

        once(index_rag.index().vectors, "upsert", choose)
        self.save(one_of_each(customer)[2])
        self.assertEqual(["pending"], [state for _, _, state in self.queued(customer)])
        self.work("embed")
        self.assertEqual({"instruction of voyage-4", "instruction of openai/text-embedding-3-small"},
                         {label for label, _ in self.vectors(customer)})
        self.assertEqual([], self.queued(customer))

    def test_a_model_the_registry_does_not_know_yet_delays_the_vectors_only(self):
        customer = self.customer(model="voyage-99")
        self.save(*one_of_each(customer))
        self.assertEqual(4, len(self.words(customer, "kettle")))
        self.assertEqual(4, len(self.queued(customer)))
        self.assertEqual(["m0"], self.deliver(self.event("queue-missing", customer)), "it waits for the model")
        self.assertEqual([], self.sent)
        clock = self.clock()
        for _ in range(2):
            clock.on += 3600
            for worker in ("sweep", "poll", "embed"):
                self.work(worker)
        self.assertEqual([], self.vendors.accounts[self.key_of(customer)].requests)
        self.assertGreater(self.counted("rag_adapter_errors_total", code="unknown_model"), 0)

        self.put("EmbeddingModelRegistry", modelType="voyage", modelName="voyage-99", dims=1024, maxTokens=32000,
                 batchCapable=True)
        self.new_process()
        clock.on += 3600
        self.work("embed")
        self.assertEqual([("instruction of voyage/voyage-99", "instruction"), ("part of voyage/voyage-99", "part")], self.vectors(customer))
        self.work("sweep")
        self.assertEqual({"submitted"}, {state for _, _, state in self.queued(customer)})

    def test_a_cluster_at_a_private_address_is_never_reached(self):
        customer = self.customer()
        self.put("CustomerVectorDBConfig", customerId=customer, vendor="ZILLIZ", endpoint=sealed("https://10.0.0.5"),
                 token=sealed("token"))
        self.save(*one_of_each(customer))
        self.assertEqual({}, self.clusters)
        self.assertEqual(KEYS, self.words(customer, "kettle"))


class OtherCustomersTest(IndexCase):
    def setUp(self):
        super().setUp()
        self.ann, self.ben = self.customer(), self.customer()
        self.entries = one_of_each(self.ann)
        self.save(*self.entries)
        self.before = self.state(self.ann)

    def state(self, customer):
        return self.words(customer), self.queued(customer), self.vectors(customer)

    def as_ben(self, name, **more):
        return [self.event(name, self.ben, entry.kind, entry.key, entry.parent, **more) for entry in self.entries]

    def test_an_event_reaches_only_its_own_customers_items(self):
        self.assertEqual([], self.deliver(*self.as_ben("upsert")))
        self.assertEqual(self.before, self.state(self.ann))
        self.assertEqual(([], [], []), self.state(self.ben))
        self.assertEqual([], self.vendors.accounts[self.key_of(self.ben)].requests)

    def test_queue_missing_queues_only_its_own_customers_items(self):
        self.deliver(self.event("queue-missing", self.ben))
        self.deliver(*(message for message, _ in self.sent))
        self.assertEqual(self.before, self.state(self.ann))
        self.assertEqual([], self.queued(self.ben))


class QueueTest(IndexCase):
    """What the indexer tells SQS."""

    def test_only_the_event_that_failed_comes_again(self):
        from conformance import library

        customer = self.customer()
        good, bad = library.memory(customer, "MEM#good", "kettle"), library.versioned(customer, "part", "bad", "Tone", "kettle")
        self.store(good, bad)
        self.breaks("Query", self.source.tables.parts)
        self.assertEqual(["m0"], self.deliver(self.upsert(bad), self.upsert(good)))
        self.assertEqual(["MEM#good"], self.words(customer))

    def test_each_try_waits_longer(self):
        customer = self.customer()
        self.breaks("GetItem", self.source.tables.memories)
        for tries in range(1, 7):
            self.assertEqual(["m0"], self.deliver(self.event("upsert", customer, "memory", "MEM#k"), tries=tries))
        self.assertEqual([60, 240, 960, 3600, 3600, 3600], [seconds for _, seconds in self.waits])

    def test_an_event_nobody_can_read_goes_to_the_dead_letter_queue_without_waits(self):
        for message in ({"v": 9}, {"v": 1, "event": "upsert"}, "text"):
            self.assertEqual(["m0"], self.deliver(message))
        self.assertEqual([0, 0, 0], [seconds for _, seconds in self.waits])

    def test_an_event_that_cannot_be_delayed_is_given_back_all_the_same(self):
        customer = self.customer()
        self.breaks("GetItem", self.source.tables.memories)
        self.breaks("ChangeMessageVisibility", service="sqs")
        self.assertEqual(["m0"], self.deliver(self.event("upsert", customer, "memory", "MEM#k")))

    def test_an_event_that_dies_is_counted_by_whose_failure_it_is(self):
        customer, platform = self.customer(), self.customer(cluster="platform", key=False)
        self.platform_cluster(platform)
        for whose in (customer, platform):
            self.save(*one_of_each(whose))
        chats = self.event("delete-vectors", customer, "conversation")

        def dead():
            return {source: self.counted("index_events_dead_total", source=source) for source in ("customer", "service")}

        for host, messages, source in (
                (self.host_of(customer), (chats, self.event("queue-missing", customer, "memory")), "customer"),
                (PLATFORM_HOST, (self.event("delete-vectors", platform, "conversation"),), "service")):
            self.away = {host}
            for message in messages:
                with self.subTest(message=message):
                    before = dead()
                    for tries in range(1, 5):
                        self.assertEqual(["m0"], self.deliver(message, tries=tries))
                    self.assertEqual(before, dead())
                    self.assertEqual(["m0"], self.deliver(message, tries=5))
                    self.assertEqual({**before, source: before[source] + 1}, dead())
        self.away = set()
        before = dead()
        self.deliver({"v": 9}, tries=5)
        self.breaks("GetItem", self.source.tables.memories)
        self.deliver(self.event("upsert", customer, "memory", "MEM#k"), tries=5)
        self.assertEqual({**before, "service": before["service"] + 2}, dead())

    def test_an_event_the_indexer_sends_is_grouped_by_its_customer(self):
        ann, ben = self.customer(), self.customer()
        with mock.patch.object(self, "_sqs_SendMessage", side_effect=lambda client, given: {}) as send:
            self.deliver(self.event("delete", ann, "memory", "MEM#n"), self.event("delete-customer", ben))
        groups = [(json.loads(call.args[1]["MessageBody"])["customerId"], call.args[1]["MessageGroupId"])
                  for call in send.call_args_list]
        self.assertEqual({(ann, ann), (ben, ben)}, set(groups))

    def test_before_the_parameter_is_there_the_events_wait(self):
        customer = self.customer()
        entry = one_of_each(customer)[1]
        self.store(entry)
        value = self.parameters.pop(PARAMETER)
        with self.assertLogs(level=logging.WARNING) as logs:
            self.assertEqual(["m0"], self.deliver(self.upsert(entry)))
        self.assertIn("code=index_postgres_not_configured", "".join(logs.output))
        self.parameters[PARAMETER] = value
        self.assertEqual([], self.deliver(self.upsert(entry)))

    def test_a_new_password_is_read_after_the_first_call_that_fails(self):
        from psycopg.conninfo import make_conninfo

        customer = self.customer()
        entry = one_of_each(customer)[1]
        self.store(entry)
        value = self.parameters[PARAMETER]
        self.parameters[PARAMETER] = json.dumps({"dsn": make_conninfo(json.loads(value)["dsn"], user="nobody")})
        self.assertEqual(["m0"], self.deliver(self.upsert(entry)))
        self.parameters[PARAMETER] = value
        self.assertEqual([], self.deliver(self.upsert(entry)))
        self.assertEqual(["MEM#1"], self.words(customer))


class LateTest(IndexCase):
    """An event may come weeks after what it tells of, and twice."""

    LONG_AGO = "2026-11-01T08:00:00Z"

    def every_event(self, customer) -> list[dict]:
        examples = json.loads((Path(__file__).parent / "fixtures" / "index_events.json").read_text())["valid"]
        return [{**example["message"], "customerId": customer, "occurredAt": self.LONG_AGO}
                for example in examples if example["sender"] == "proxy"]

    def ends_and_leaves_nothing(self, customer):
        for message in self.every_event(customer):
            with self.subTest(message["event"], kind=message.get("kind")):
                self.sent.clear()
                self.assertEqual([], self.deliver(message, message))
                # What it sent itself for later.
                again, self.sent = [sent for sent, _ in self.sent], []
                self.assertEqual([], self.deliver(*again))
        self.assertEqual(([], [], []), (self.words(customer), self.vectors(customer), self.queue(customer)))
        self.assertEqual({}, {name: value for name, value, _ in self.metrics.written
                              if name in ("index_events_dead_total", "index_long_holds_total", "rag_items_parked_total",
                                          "index_vendor_jobs_left_total")})

    def test_of_a_customer_of_whom_no_row_is_left_every_event_ends(self):
        self.ends_and_leaves_nothing(self.customer(key=False, cluster=False))
        self.ends_and_leaves_nothing("CU-0000deadbeef")

    def test_a_save_whose_item_is_gone_ends_and_the_other_customers_stay(self):
        ann, ben = self.customer(), self.customer()
        self.save(*one_of_each(ann), *one_of_each(ben))
        mine = self.words(ben)
        self.forget(*one_of_each(ann))
        self.assertEqual([], self.deliver(*(self.upsert(entry, occurredAt=self.LONG_AGO) for entry in one_of_each(ann) * 2)))
        self.assertEqual(([], []), (self.words(ann), self.queue(ann)))
        self.assertEqual(KEYS, sorted(mine))
        self.assertEqual(mine, self.words(ben))


class QueueMissingTest(IndexCase):
    def test_what_was_saved_before_the_first_key_is_queued(self):
        customer = self.customer(key=False)
        self.save(*one_of_each(customer))
        self.give_key(customer)

        self.assertEqual([], self.deliver(self.event("queue-missing", customer)))
        self.assertEqual(sorted((*BATCH, *AT_ONCE)), sorted(message["kind"] for message, _ in self.sent))
        kinds, self.sent[:] = [message for message, _ in self.sent], []
        self.assertEqual([], self.deliver(*kinds))
        self.assertEqual(4, len(self.queued(customer)))
        # A save that began before the change may have ended after the first look.
        self.assertEqual([({**message, "pass": 2}, 900) for message in kinds], self.sent)
        second, self.sent[:] = [message for message, _ in self.sent], []
        self.assertEqual(([], []), (self.deliver(*second), self.sent))

    def test_a_try_that_fails_sends_no_second_look(self):
        customer = self.customer(key=False)
        self.save(*one_of_each(customer))
        self.give_key(customer)
        broken = self.breaks("GetItem", "CustomerPreferences")
        event = self.event("queue-missing", customer, "conversation")
        self.assertEqual((["m0"], []), (self.deliver(event, tries=4), self.sent))
        del self.broken[broken]
        self.assertEqual([], self.deliver(event, tries=5))
        self.assertEqual([({**event, "pass": 2}, 900)], self.sent_as_events())

    def sent_as_events(self):
        return [({**message, "occurredAt": message["occurredAt"].replace("+00:00", "Z")}, delay) for message, delay in self.sent]

    def test_chats_stay_out_without_a_yes(self):
        customer = self.customer(key=False, index_chats=False)
        self.save(*one_of_each(customer))
        self.give_key(customer)
        self.assertEqual([], self.deliver(self.event("queue-missing", customer, "conversation")))
        self.assertEqual([], self.queued(customer))

    def test_a_long_list_goes_on_in_an_event_of_its_own(self):
        from conformance import library
        from handlers import index_events_lambda
        from services import index_actions, index_rag

        customer = self.customer(key=False)
        self.save(*(library.memory(customer, f"MEM#{n:02d}", f"kettle {n}") for n in range(12)))
        self.give_key(customer)
        whole = index_rag.index().queue_missing
        self.sent.append((self.event("queue-missing", customer, "memory"), 0))
        runs = 0
        with mock.patch.object(index_rag.index(), "queue_missing", lambda *a, **k: whole(*a, **k, limit=5)):
            while self.sent:
                message, _ = self.sent.pop()
                if message.get("pass") == 2:
                    continue
                index_actions.act(self.parsed(message), index_events_lambda._send, deadline=time.time() + 20)
                runs += 1
                self.assertEqual(min(5 * runs, 12), len(self.queued(customer)))
        self.assertEqual(3, runs)

    def parsed(self, message):
        from services.index_events import parse

        return parse(json.dumps(message))

    def test_a_second_look_queues_what_is_missing_and_ends_no_wait(self):
        customer = self.customer(key=False)
        self.save(*one_of_each(customer))
        self.give_key(customer)
        account = self.vendors.accounts.pop(self.key_of(customer))
        self.assertEqual([], self.deliver(self.event("queue-missing", customer, "instruction")))
        self.work("embed")
        self.vendors.accounts[self.key_of(customer)] = account

        self.assertEqual([], self.deliver(self.event("queue-missing", customer, **{"pass": 2})))
        self.assertEqual({2}, {message["pass"] for message, _ in self.sent})
        self.assertEqual([], self.deliver(*(message for message, _ in self.sent)))
        self.assertEqual(4, len(self.queued(customer)))
        self.work("embed")
        self.assertEqual([], self.vectors(customer), "the refused key's wait goes on")

    def moved(self, family="voyage-4"):
        """A customer with items embedded by Voyage who embeds with OpenAI now, and `family` noted."""
        customer = self.customer()
        self.save(*one_of_each(customer))
        self.work("embed")
        self.give_key(customer, "openai")
        self.preferences(customer, indexChats=True, embeddingModel="text-embedding-3-small", embeddedFamily=family)
        return customer, self.vendors.accounts[self.key_of(customer, "openai")]

    def test_another_family_embeds_older_items_only_after_the_customer_asked(self):
        customer, openai = self.moved()
        before = self.queued(customer)
        for run in (1, 2):
            self.assertEqual([], self.deliver(self.event("queue-missing", customer, **({"pass": run} if run == 2 else {}))))
            self.assertEqual([], self.deliver(*(message for message, _ in self.sent)))
        self.work("embed")
        self.assertEqual((before, []), (self.queued(customer), openai.requests))

        # The proxy notes the new family as the customer asks.
        self.preferences(customer, indexChats=True, embeddingModel="text-embedding-3-small",
                         embeddedFamily="openai/text-embedding-3-small")
        self.sent.clear()
        self.assertEqual([], self.deliver(self.event("queue-missing", customer, "instruction")))
        self.work("embed")
        self.assertTrue(openai.requests)

    def test_a_family_that_is_the_models_own_or_not_noted_holds_nothing_back(self):
        for family in (None, "openai/text-embedding-3-small"):
            with self.subTest(family=family):
                customer, openai = self.moved(family)
                self.assertEqual([], self.deliver(self.event("queue-missing", customer, "instruction")))
                self.work("embed")
                self.assertTrue(openai.requests)

    def test_a_replaced_key_is_tried_at_once(self):
        customer = self.customer()
        entry = one_of_each(customer)[2]
        account = self.vendors.accounts.pop(self.key_of(customer))
        self.save(entry)
        self.work("embed")
        self.assertEqual([], self.vectors(customer))
        self.vendors.accounts[self.key_of(customer)] = account
        self.work("embed")
        self.assertEqual([], self.vectors(customer), "the customer is on hold after a refused key")

        self.assertEqual([], self.deliver(self.event("queue-missing", customer)))
        self.work("embed")
        self.assertEqual(["instruction"], [key for _, key in self.vectors(customer)])


class KilledTest(IndexCase):
    def test_the_next_try_finishes_what_a_killed_one_began(self):
        from pipeline_case import Killed, kill, once
        from services import index_rag

        for place, name in (("text", "put"), ("pending", "upsert"), ("vectors", "upsert"), ("pending", "settle")):
            for before in (True, False):
                with self.subTest(killed_at=f"{place}.{name}", before=before):
                    customer = self.customer()
                    entry = one_of_each(customer)[2]
                    self.store(entry)
                    store = getattr(index_rag.index(), place)
                    once(store, name, kill, before=before)
                    with self.assertRaises(Killed):
                        self.deliver(self.upsert(entry))
                    self.new_process()
                    self.assertEqual([], self.deliver(self.upsert(entry), tries=2))
                    self.work("embed")
                    self.assertEqual(["instruction"], self.words(customer, "kettle"))


class QuietTest(IndexCase):
    def test_no_log_and_no_event_holds_text_or_names_an_item(self):
        customer = self.customer()
        entries = one_of_each(customer, word="Zanzibar")
        self.store(*entries)
        with self.assertLogs(level=logging.INFO) as logs:
            self.breaks("Query", self.source.tables.parts)
            self.deliver(*map(self.upsert, entries))
            self.vendors.accounts[self.key_of(customer)].fail_next(RuntimeError("Zanzibar"), RuntimeError("Zanzibar"))
            self.work("sweep")
            self.deliver({"v": 1, "event": "upsert", "text": "Zanzibar", "customerId": customer})
            self.deliver(self.event("queue-missing", customer))
        printed = "\n".join(logs.output)
        for word in ("Zanzibar", customer, "copper", "Shopping", "MEM#1"):
            self.assertNotIn(word, printed)
        self.assertNotIn("Zanzibar", json.dumps(self.sent))


class FrozenTest(IndexCase):
    """Clusters that stop in the middle: their connections stay open, and nothing answers."""
    LIMIT = 1.0

    def setUp(self):
        super().setUp()
        self._patch(mock.patch.dict(os.environ, RAG_VECTOR_TIMEOUT_SECONDS=str(self.LIMIT)))
        self.new_process()

    def ends(self, message, *, clusters, tries=1) -> list[str]:
        """Which message came back, after no more than one request's time for each of the clusters."""
        began = time.monotonic()
        came_back = self.deliver(message, tries=tries)
        self.assertLess(time.monotonic() - began, clusters * self.LIMIT + 2)
        return came_back

    def frozen(self, *, connected):
        """A customer with two clusters that have stopped, before or after a first event connected to them."""
        customer = self.customer(index_chats=False)
        self.platform_cluster(customer)
        servers = [self.server(self.host_of(customer)), self.server(PLATFORM_HOST)]
        if connected:
            self.assertEqual([], self.deliver(self.event("delete-vectors", customer, "conversation")))
        for server in servers:
            os.kill(server.pid, signal.SIGSTOP)
        return customer

    def test_every_deletion_ends_soon_and_none_reads_as_done(self):
        for connected in (True, False):
            customer = self.frozen(connected=connected)
            for message in (self.event("delete", customer, "memory", "MEM#1"),
                            self.event("delete", customer, "conversation", "answer", "C-1"),
                            self.event("delete", customer, "conversation", parent="C-1"),
                            self.event("delete-vectors", customer, "conversation"),
                            self.event("delete-vectors", customer, "conversation", **{"pass": 2}),
                            self.event("delete-customer", customer),
                            self.event("delete-customer", customer, "memory", **{"pass": 2})):
                with self.subTest(connected=connected, message=message):
                    self.assertEqual(["m0"], self.ends(message, clusters=2))

    def test_a_save_ends_soon_and_is_paid_for_once(self):
        customer = self.frozen(connected=True)
        entry = one_of_each(customer)[2]
        self.store(entry)
        for _ in range(3):
            self.assertEqual([], self.ends(self.upsert(entry), clusters=1))
        self.assertEqual([("instruction", "instruction", "pending")], self.queued(customer))
        self.assertEqual(["instruction"], self.words(customer))
        self.assertEqual(1, len(self.vendors.accounts[self.key_of(customer)].requests))

    def test_it_is_the_customers_own_failure(self):
        customer = self.frozen(connected=True)
        self.save(one_of_each(customer)[1])
        self.assertEqual(["m0"], self.ends(self.event("queue-missing", customer, "memory"), clusters=1, tries=5))
        self.assertEqual((1, 0), tuple(self.counted("index_events_dead_total", source=source)
                                       for source in ("customer", "service")))


@needs_index_packages
class CodeTest(unittest.TestCase):
    def test_a_failure_is_named_by_its_code_or_its_class_only(self):
        from botocore.exceptions import ClientError
        from services.index_codes import code_of

        coded = RuntimeError("the text of a chat")
        self.assertEqual("RuntimeError", code_of(coded))
        coded.code = "postgres_unavailable"
        self.assertEqual("postgres_unavailable", code_of(coded))
        coded.code = "the text of a chat"
        self.assertEqual("RuntimeError", code_of(coded))
        self.assertEqual("ThrottlingException",
                         code_of(ClientError({"Error": {"Code": "ThrottlingException", "Message": "CU-1"}}, "GetItem")))
