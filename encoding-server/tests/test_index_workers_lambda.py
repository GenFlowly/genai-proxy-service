import json
import logging
import os
import socket
import subprocess
import sys
import time
from datetime import datetime, timezone
from pathlib import Path
from unittest import mock

from tests.index_stack import WRITER_SECRET, IndexCase, sealed
from tests.test_index_events_lambda import one_of_each

HOUR = 3600.0


class WorkersCase(IndexCase):
    def memories(self, customer, count, word="kettle"):
        from conformance import library

        entries = [library.memory(customer, f"MEM#{n:03d}", f"A {word}, the {n}th.") for n in range(count)]
        self.save(*entries)
        return entries

    def jobs(self, customer, vendor="voyage") -> dict:
        """The customer's batch jobs at their vendor."""
        return self.vendors.accounts[self.key_of(customer, vendor)].batches

    def finish(self, customer, *, vendor="voyage", **how):
        account = self.vendors.accounts[self.key_of(customer, vendor)]
        for job_id, batch in account.batches.items():
            if batch["status"] == "validating":
                account.finish(job_id, **how)

    def later(self, seconds):
        """The clock of everything below the handlers, so much further on."""
        now = time.time
        patch = mock.patch.object(time, "time", lambda: now() + seconds)
        patch.start()
        self.addCleanup(patch.stop)

    def states(self, customer) -> dict:
        out = {}
        for _, _, state in self.queued(customer):
            out[state] = out.get(state, 0) + 1
        return out


class SweepTest(WorkersCase):
    def test_each_customer_gets_a_job_of_their_own_and_the_rest_waits(self):
        ann, ben = self.customer(), self.customer(vendor="openai")
        with mock.patch.dict(os.environ, RAG_SWEEP_MAX_ITEMS="80", RAG_PARTITION_MAX_ITEMS="40"):
            self.new_process()
            self.memories(ann, 50, "teapot")
            self.memories(ben, 50, "saucer")
            self.work("sweep")
            self.assertEqual((1, 1), (len(self.jobs(ann)), len(self.jobs(ben, "openai"))))
            self.assertEqual([{"submitted": 40, "pending": 10}] * 2, [self.states(ann), self.states(ben)])
            self.work("sweep")
        self.assertEqual([{"submitted": 50}] * 2, [self.states(ann), self.states(ben)])
        self.assertNotIn("saucer", self.vendors.saw(self.key_of(ann)))
        self.assertNotIn("teapot", self.vendors.saw(self.key_of(ben, "openai")))

    def test_an_item_saved_again_is_sent_once_as_it_is_now(self):
        from conformance import library

        customer = self.customer()
        self.memories(customer, 1, "teapot")
        self.save(library.memory(customer, "MEM#000", "A saucer.", version=2, updated="2026-12-21T10:00:00Z"))
        self.work("sweep")
        seen = self.vendors.saw(self.key_of(customer))
        self.assertIn("saucer", seen)
        self.assertNotIn("teapot", seen)

    def test_a_customer_whose_key_cannot_be_read_does_not_hold_up_the_others(self):
        ann, ben = self.customer(), self.customer()
        self.memories(ann, 2)
        self.memories(ben, 2)
        self.put("CustomerVendorApiKeys", customerId=ann, aiVendor="VOYAGE", apiKey="bm90IGEgc2VjcmV0")
        self.work("sweep")
        self.assertEqual({"pending": 2}, self.states(ann))
        self.assertEqual({"submitted": 2}, self.states(ben))


class FullSizeTest(WorkersCase):
    """A stage's limits as they are: 2,000 items to a sweep, 1,000 to a customer and 1,000 inputs to a job."""

    def lines(self, customer, vendor):
        """(texts, how many jobs) of everything the customer's vendor was sent."""
        account = self.vendors.accounts[self.key_of(customer, vendor)]
        texts = []
        for job_id in account.batches:
            for line in account.lines(job_id):
                given = line["body"]["input"]
                texts.extend([given] if isinstance(given, str) else given)
        return texts, len(account.batches)

    def test_2500_items_of_two_customers_at_two_vendors(self):
        from conformance import library

        ann, ben = self.customer(), self.customer(vendor="openai")
        long = " ".join(f"The kettle of shelf {n} is made of copper and stands beside the teapot." for n in range(60))
        for customer, word in ((ann, "teapot"), (ben, "saucer")):
            # Every other item of ann's takes more than one input.
            self.save(*(library.memory(customer, f"MEM#{n:04d}", f"{word} {n:04d}. {long if word == 'teapot' and n % 2 else ''}")
                        for n in range(1250)))
        self.save(*(library.memory(ann, f"MEM#{n:04d}", f"teapot {n:04d}, the newer one.", version=2,
                                   updated="2026-12-21T10:00:00Z") for n in range(0, 100, 2)))
        self.assertEqual([{"pending": 1250}] * 2, [self.states(ann), self.states(ben)])

        report = self.work("sweep")
        self.assertEqual(("done", False, 2000), (report["result"], report["stopped"], report["submitted"]))
        self.assertEqual([{"submitted": 1000, "pending": 250}] * 2, [self.states(ann), self.states(ben)])
        self.assertEqual((2, 1), (self.lines(ann, "voyage")[1], self.lines(ben, "openai")[1]), "three jobs")
        for customer, vendor in ((ann, "voyage"), (ben, "openai")):
            account = self.vendors.accounts[self.key_of(customer, vendor)]
            self.assertTrue(all(len(account.lines(job)) <= 1000 for job in account.batches))

        self.work("sweep")
        self.assertEqual([{"submitted": 1250}] * 2, [self.states(ann), self.states(ben)])
        texts, _ = self.lines(ann, "voyage")
        for n in range(1250):
            newer = n < 100 and not n % 2
            self.assertEqual([1, newer], [sum(text.startswith(f"teapot {n:04d}") for text in texts),
                                          any(text.startswith(f"teapot {n:04d}, the newer") for text in texts)])
        self.assertFalse(any("saucer" in text for text in texts))
        self.assertEqual([f"saucer {n:04d}." for n in range(1250)],
                         sorted(text.strip() for text in self.lines(ben, "openai")[0]))


class PollTest(WorkersCase):
    def test_a_finished_job_is_stored_and_found_by_meaning(self):
        from encoding_library.adapters.memory import hash_vector
        from services import index_rag

        customer = self.customer()
        self.memories(customer, 3)
        self.work("sweep")
        self.finish(customer)
        self.work("poll")

        self.assertEqual([("memory_voyage_4_large", f"MEM#00{n}") for n in range(3)], self.vectors(customer))
        self.assertEqual([], self.queued(customer))
        rag = index_rag.index()
        hits = rag.vectors.search(customer, rag.spec("voyage/voyage-4-large"), hash_vector("A kettle, the 1th.", 1024),
                                  kinds=["memory"], top_k=1)
        self.assertEqual(["MEM#001"], [hit.ref.key for hit in hits])
        self.work("poll")
        self.assertEqual(3, len(self.vectors(customer)))

    def test_what_the_vendor_counted_is_added_to_the_customers_usage(self):
        customer = self.customer()
        self.memories(customer, 3)
        self.work("sweep")
        self.finish(customer, tokens=7)
        self.work("poll")
        rows = self.dynamodb.query(TableName="CustomerAIUsage", KeyConditionExpression="customerId = :c",
                                   ExpressionAttributeValues={":c": {"S": customer}})["Items"]
        usage = json.dumps(rows)
        self.assertIn("voyage-4-large", usage)
        self.assertIn('"21"', usage)

    def test_an_item_deleted_while_its_job_runs_is_not_stored(self):
        customer = self.customer()
        self.memories(customer, 2)
        self.work("sweep")
        self.source.delete("memory", {"customerId": customer, "memoryId": "MEM#000"})
        self.finish(customer)
        self.work("poll")
        self.assertEqual([("memory_voyage_4_large", "MEM#001")], self.vectors(customer))
        self.assertEqual((["MEM#001"], []), (self.words(customer), self.queued(customer)))

    def test_a_no_given_while_the_job_runs_keeps_its_vectors_out(self):
        from conformance import library

        customer = self.customer()
        self.save(library.exchange(customer, "C-1", "answer", "Which kettle?", "The copper one."))
        self.work("sweep")
        self.preferences(customer, indexChats=False)
        self.finish(customer)
        self.work("poll")
        self.assertEqual(([], ["answer"]), (self.vectors(customer), self.words(customer)))

    def test_an_expired_job_is_sent_again(self):
        customer = self.customer()
        self.memories(customer, 2)
        self.work("sweep")
        self.finish(customer, status="expired", reached=0)
        self.work("poll")
        self.assertEqual({"pending": 2}, self.states(customer))
        self.later(HOUR)
        self.work("sweep")
        self.assertEqual(2, len(self.jobs(customer)))
        self.finish(customer)
        self.work("poll")
        self.assertEqual(2, len(self.vectors(customer)))

    def test_after_the_cutoff_an_item_no_longer_waits_for_its_job(self):
        customer = self.customer()
        self.memories(customer, 2)
        self.work("sweep")
        self.later(13 * HOUR)
        self.work("poll")
        self.assertEqual(2, len(self.vectors(customer)))
        self.assertEqual([], self.queued(customer))

    def test_a_result_is_stored_for_the_customer_of_the_job_only(self):
        ann, ben = self.customer(), self.customer()
        self.memories(ann, 2)
        self.memories(ben, 2)
        self.work("sweep")
        self.finish(ann)
        self.work("poll")
        self.assertEqual((2, 0), (len(self.vectors(ann)), len(self.vectors(ben))))
        self.assertEqual({"submitted": 2}, self.states(ben))


class EmbedTest(WorkersCase):
    def test_a_save_that_could_not_be_embedded_is_made_good(self):
        from conformance import library

        customer = self.customer()
        account = self.vendors.accounts.pop(self.key_of(customer))
        self.save(library.versioned(customer, "instruction", "I-1", "Kettles", "Compare them."))
        self.assertEqual([], self.vectors(customer))
        self.vendors.accounts[self.key_of(customer)] = account
        self.later(HOUR)
        self.work("embed")
        self.assertEqual([("instructions_voyage_4_large", "I-1")], self.vectors(customer))
        self.assertEqual([], self.queued(customer))


class ReturnsTest(WorkersCase):
    """The sweep sends dead letters to the queue again."""

    def died(self, occurred, sent, customer="CU-dead", **more) -> dict:
        """An event that occurred and was last sent so many hours ago."""
        now = time.time()
        message = self.event("upsert", customer, "memory", f"MEM#{len(self.dead)}",
                             occurredAt=datetime.fromtimestamp(now - occurred * HOUR, timezone.utc).isoformat(), **more)
        self.dies(message, sent=now - sent * HOUR)
        return message

    def test_an_event_returns_after_six_hours_and_then_after_twice_the_wait_each_time(self):
        due = [self.died(6.1, 6.1), self.died(15, 7.6), self.died(13 * 24, 13 * 24)]
        early = [self.died(5, 5), self.died(15, 7.4), self.died(100, 49)]
        self.assertEqual("done", self.work("sweep")["result"])
        self.assertEqual([(message, 0) for message in due], self.sent)
        self.assertEqual(["CU-dead"] * 3, self.groups)
        self.assertEqual(early, [json.loads(letter["body"]) for letter in self.dead.values()])
        self.assertEqual(3, self.counted("index_events_returned_total"))

    def test_one_that_goes_on_failing_returns_seven_times_at_most(self):
        from services import index_returns

        returns, sent, now = 0, 0.0, 0.0
        while now < 60 * 24 * HOUR:
            now += HOUR / 2
            if index_returns.due(0.0, sent, now):
                returns, sent = returns + 1, now
        self.assertIn(returns, (5, 6, 7))
        self.assertLess(sent, index_returns.OLDEST)

    def test_what_is_too_old_or_not_readable_stays_for_a_person(self):
        self.died(15 * 24, 30)
        self.dies("not json", sent=time.time() - 30 * HOUR)
        self.dies({"v": 2, "event": "upsert"}, sent=time.time() - 30 * HOUR)
        self.work("sweep")
        self.assertEqual(([], 3), (self.sent, len(self.dead)))

    def test_many_return_in_one_run(self):
        for _ in range(25):
            self.died(7, 7)
        self.work("sweep")
        self.assertEqual((25, {}), (len(self.sent), self.dead))

    def test_nothing_returns_while_the_index_does_not_answer(self):
        from handlers.index_workers_lambda import WorkerFailed

        self.died(7, 7)
        value = self.secrets.pop(WRITER_SECRET)
        self.new_process()
        self.assertEqual("not_configured", self.work("sweep")["result"])
        self.secrets[WRITER_SECRET] = json.dumps({"dsn": self.postgres.dsn("rag_writer") + " port=9"})
        self.new_process()
        with self.assertRaises(WorkerFailed):
            self.work("sweep")
        self.assertEqual(([], 1), (self.sent, len(self.dead)))
        self.secrets[WRITER_SECRET] = value
        self.new_process()
        self.work("sweep")
        self.assertEqual((1, {}), (len(self.sent), self.dead))

    def test_only_the_sweep_returns_them(self):
        self.died(7, 7)
        self.work("poll")
        self.work("embed")
        self.assertEqual(([], 1), (self.sent, len(self.dead)))

    def test_a_queue_that_fails_stops_no_sweep_and_loses_nothing(self):
        customer = self.customer()
        self.memories(customer, 1)
        self.died(7, 7)
        for operation in ("ReceiveMessage", "SendMessage"):
            with self.subTest(operation):
                broken = self.breaks(operation, service="sqs")
                for letter in self.dead.values():
                    letter["hidden_until"] = 0.0
                self.assertEqual("done", self.work("sweep")["result"])
                self.assertEqual(([], 1), (self.sent, len(self.dead)))
                del self.broken[broken]
        self.assertEqual({"submitted": 1}, self.states(customer))
        self.assertEqual(2, self.counted("index_events_return_failed_total"))


class RunTest(WorkersCase):
    """One run of a worker, and what the next one finds."""

    def test_with_little_time_left_nothing_is_sent(self):
        customer = self.customer()
        self.memories(customer, 2)
        self.assertTrue(self.work("sweep", seconds=100)["stopped"])
        self.assertEqual([], self.vendors.accounts[self.key_of(customer)].requests)
        self.work("sweep")
        self.assertEqual({"submitted": 2}, self.states(customer))

    def test_every_run_notes_that_the_stage_writes_to_this_database(self):
        for name in ("sweep", "poll", "embed"):
            self.postgres.run("rag_owner", "DELETE FROM rag.rag_sign_ins")
            self.work(name)
            self.assertEqual([("development", "worker")], self.postgres.run("rag_reader", "SELECT stage, who FROM rag.rag_sign_ins"))
            self.assertEqual([], self.sent)

    def test_a_sign_in_that_cannot_be_noted_stops_no_run(self):
        from services import index_text

        self.memories(customer := self.customer(), 1)
        with mock.patch.object(index_text, "sign_in", side_effect=RuntimeError("a secret")), \
                self.assertLogs("handlers.index_workers_lambda", "WARNING") as logs:
            self.assertEqual("done", self.work("sweep")["result"])
        self.assertEqual({"submitted": 1}, self.states(customer))
        self.assertNotIn("a secret", "".join(logs.output))

    def test_before_the_secret_has_a_value_there_is_nothing_to_do(self):
        self.secrets.clear()
        for name in ("sweep", "poll", "embed"):
            self.assertEqual({"result": "not_configured"}, self.work(name))

    def moved_to_openai(self):
        """A customer whose job is ready at Voyage, which they have left."""
        ann = self.customer()
        self.memories(ann, 2, "teapot")
        self.work("sweep")
        self.finish(ann)
        self.give_key(ann, "openai")
        self.preferences(ann, indexChats=True, embeddingModel="text-embedding-3-small")
        return ann, self.vendors.accounts[self.key_of(ann)]

    def test_a_vendor_the_customer_has_left_deletes_its_jobs_and_embeds_nothing(self):
        ann, voyage = self.moved_to_openai()
        ben = self.customer()
        asked = len(voyage.requests)
        self.assertEqual("done", self.work("poll")["result"])
        self.assertEqual({}, voyage.files)
        sent = {(request["method"], request["path"].split("/")[-1]) for request in voyage.requests[asked:]
                if request["method"] == "POST"}
        self.assertLessEqual(sent, {("POST", "cancel")})
        self.assertEqual([], self.vectors(ann))
        self.assertEqual({"pending": 2}, self.states(ann))
        self.assertEqual([], self.vendors.accounts[self.key_of(ben)].requests)

    def test_the_key_of_a_former_vendor_that_cannot_be_read_gives_up_nothing(self):
        ann, voyage = self.moved_to_openai()
        real = self.dynamodb.get_item(TableName="CustomerVendorApiKeys", Key={
            "customerId": {"S": ann}, "aiVendor": {"S": "VOYAGE"}})["Item"]
        self.put("CustomerVendorApiKeys", customerId=ann, aiVendor="VOYAGE", apiKey="bm90IGEgc2VjcmV0")
        self.new_process()
        self.assertEqual("done", self.work("poll")["result"])
        self.assertTrue(voyage.files)
        self.dynamodb.put_item(TableName="CustomerVendorApiKeys", Item=real)
        self.new_process()
        self.later(24 * HOUR)
        self.work("poll")
        self.assertEqual({}, voyage.files)

    def test_a_run_is_counted_under_the_labels_its_alarm_names(self):
        """The alarm of a worker that never gets through asks for exactly these (encoding-server-cdk)."""
        for name, operation in (("sweep", "sweep"), ("poll", "poll"), ("embed", "embed_pending")):
            self.work(name)
            self.assertIn({"operation": operation, "result": "done", "service": "encoding-server"}, self.runs_counted())
        self.secrets.clear()
        self.new_process()
        self.work("sweep")
        self.assertIn({"operation": "sweep", "result": "not_configured", "service": "encoding-server"}, self.runs_counted())

    def runs_counted(self) -> list[dict]:
        return [labels for name, _, labels in self.metrics.written if name == "index_worker_runs_total"]

    def test_settings_or_a_key_that_nobody_can_read_are_counted_by_every_run(self):
        for where in ({"operation": "Decrypt", "service": "kms"}, {"operation": "GetItem", "table": "CustomerPreferences"}):
            with self.subTest(where):
                customer = self.customer()
                self.new_process()
                broken = self.breaks(**where)
                self.memories(customer, 1)
                before = self.counted("index_settings_unreadable_total", source="service")
                for runs in (1, 2, 3):
                    self.new_process()
                    self.assertEqual("done", self.work("sweep")["result"])
                    self.assertGreaterEqual(self.counted("index_settings_unreadable_total", source="service") - before, runs)
                self.assertEqual({"pending": 1}, self.states(customer))
                del self.broken[broken]

    def break_the_key(self, customer):
        self.put("CustomerVendorApiKeys", customerId=customer, aiVendor="VOYAGE",
                 apiKey=sealed("a key", customerId="CU-another", vendor="VOYAGE"))

    def break_the_consent(self, customer):
        self.preferences(customer, indexChats="yes")

    def test_what_a_customer_has_stored_and_nobody_can_ever_read_is_counted_apart(self):
        """The alarm for the one must stay free to tell of a failure that meets everybody."""
        ann, ben = self.customer(), self.customer()
        for customer in (ann, ben):
            self.save(one_of_each(customer)[0])
        self.break_the_key(ann)
        self.break_the_consent(ben)
        self.new_process()
        self.metrics.written.clear()
        self.assertEqual("done", self.work("sweep")["result"])
        self.assertEqual({("customer", "InvalidCiphertextException"), ("customer", "index_chats_unreadable")}, {
            (labels["source"], labels["code"]) for name, _, labels in self.metrics.written
            if name == "index_settings_unreadable_total"})
        self.assertEqual([{"pending": 1}] * 2, [self.states(ann), self.states(ben)])

    def test_a_sealed_key_no_lambda_can_open_for_a_reason_of_ours_is_counted_as_ours(self):
        """Every customer's sealed key is refused then, and theirs would be the wrong alarm."""
        import botocore.exceptions
        from encoding_library.utils.sealed_keys import vendor_key_aad
        from test_sealed_keys import seal

        def give(stored):
            self.put("CustomerVendorApiKeys", customerId=customer, aiVendor="VOYAGE", apiKey=stored)
            self.new_process()
            self.metrics.written.clear()

        def sealed_key():
            return seal(self.key_of(customer), vendor_key_aad(customer, "VOYAGE"))

        customer = self.customer()
        self.memories(customer, 1)
        for code, spoiled in (
                ("SealedValueError", mock.patch.dict(os.environ, SEALING_KMS_KEY_ID=" ")),
                ("IncorrectKeyException", mock.patch.dict(self.broken, {("kms", "Decrypt", None): botocore.exceptions.ClientError(
                    {"Error": {"Code": "IncorrectKeyException"}}, "Decrypt")}))):
            with self.subTest(code), spoiled:
                give(sealed_key())
                self.assertEqual("done", self.work("sweep")["result"])
                self.assertEqual({("service", code)}, {
                    (labels["source"], labels["code"]) for name, _, labels in self.metrics.written
                    if name == "index_settings_unreadable_total"})
                self.assertEqual({"pending": 1}, self.states(customer))

        with self.subTest("a value that is no sealed key"):
            give("sealed:v1:nothing")
            self.work("sweep")
            self.assertEqual({"customer"}, {labels["source"] for name, _, labels in self.metrics.written
                                            if name == "index_settings_unreadable_total"})

        give(sealed_key())
        self.work("sweep")
        self.assertEqual({"submitted": 1}, self.states(customer))

    def test_a_setting_that_stays_broken_is_counted_often_enough_for_one_alarm(self):
        """The alarm is on for three hours after a count: a longer silence would end it, and the next count mail again."""
        clock = self.clock()
        for spoil in (self.break_the_key, self.break_the_consent):
            with self.subTest(spoil.__name__):
                for row in self.dynamodb.scan(TableName="embedding-queue")["Items"]:
                    self.dynamodb.delete_item(TableName="embedding-queue", Key={"pk": row["pk"], "sk": row["sk"]})
                customer = self.customer()
                self.save(one_of_each(customer)[0])
                spoil(customer)
                counted = []
                for _ in range(16):
                    self.new_process()
                    self.metrics.written.clear()
                    for name in ("sweep", "poll", "embed"):
                        self.work(name)
                    counted.append(self.counted("index_settings_unreadable_total", source="customer"))
                    clock.on += 1800
                silences = "".join("x" if n else "." for n in counted).split("x")
                self.assertLess(max(map(len, silences)), 5, counted)

    def test_without_postgres_a_run_fails_before_it_takes_an_item(self):
        from handlers.index_workers_lambda import WorkerFailed
        from psycopg.conninfo import make_conninfo

        customer = self.customer()
        self.memories(customer, 2)
        before, value = self.queue(customer), self.secrets["writer-secret"]
        self.secrets["writer-secret"] = json.dumps({"dsn": make_conninfo(json.loads(value)["dsn"], user="nobody")})
        self.new_process()
        for name in ("sweep", "poll", "embed"):
            with self.assertRaisesRegex(WorkerFailed, "^postgres_unavailable$"):
                self.work(name)
        self.assertEqual(before, self.queue(customer))

        self.secrets["writer-secret"] = value
        self.work("sweep")
        self.assertEqual({"submitted": 2}, self.states(customer))

    def test_a_new_password_is_found_within_the_run(self):
        from psycopg.conninfo import make_conninfo
        from services import index_rag

        customer, value = self.customer(), self.secrets["writer-secret"]
        self.memories(customer, 2)
        self.secrets["writer-secret"] = json.dumps({"dsn": make_conninfo(json.loads(value)["dsn"], user="nobody")})
        self.new_process()
        index_rag.index()
        self.secrets["writer-secret"] = value
        self.work("sweep")
        self.assertEqual({"submitted": 2}, self.states(customer))

    def test_the_next_run_finishes_what_a_killed_one_began(self):
        from pipeline_case import Killed, kill, once
        from services import index_rag

        def end_at(place, name, before, run):
            once(getattr(index_rag.index(), place), name, kill, before=before)
            with self.assertRaises(Killed):
                self.work(run)
            self.new_process()

        for place, name, run in (("jobs", "put", "sweep"), ("jobs", "change", "sweep"), ("pending", "mark_submitted", "sweep"),
                                 ("vectors", "upsert", "poll"), ("pending", "settle", "poll"), ("jobs", "finish", "poll")):
            for before in (True, False):
                with self.subTest(killed_at=f"{place}.{name}", before=before):
                    customer = self.customer()
                    self.memories(customer, 3)
                    if run == "poll":
                        self.work("sweep")
                        self.finish(customer)
                    end_at(place, name, before, run)
                    for hours in range(1, 15):
                        if not self.queued(customer):
                            break
                        now = time.time
                        with mock.patch.object(time, "time", lambda: now() + hours * HOUR):
                            self.work("sweep")
                            self.finish(customer)
                            self.work("poll")
                    self.assertEqual([("memory_voyage_4_large", f"MEM#00{n}") for n in range(3)], self.vectors(customer))
                    self.assertEqual([], self.queued(customer))

    def test_no_log_names_a_customer_an_item_or_a_word(self):
        customer = self.customer()
        self.memories(customer, 2, "Zanzibar")
        with self.assertLogs(level=logging.INFO) as logs:
            self.work("sweep")
            self.finish(customer, errors={})
            self.vendors.accounts[self.key_of(customer)].fail_next(RuntimeError("Zanzibar"))
            self.work("poll")
            self.work("poll")
        printed = "\n".join(logs.output)
        self.assertIn("index_worker operation=sweep", printed)
        for word in ("Zanzibar", customer, "MEM#"):
            self.assertNotIn(word, printed)


class TimeTest(WorkersCase):
    """A stage of its own: the job of another test's customer would be counted too."""

    def test_a_vendor_that_does_not_answer_is_waited_for_until_the_deadline_only(self):
        from conformance import library
        from handlers.index_workers_lambda import SPARE_SECONDS

        batches, calls = self.customer(), self.customer()
        self.memories(batches, 3)
        clock = self.clock()
        self.vendors.hangs = clock
        self.save(library.versioned(calls, "instruction", "I-1", "Kettles", "Compare them."))
        self.assertEqual({"pending": 1}, self.states(calls))

        def ends_in_time(run):
            limit = time.time() + SPARE_SECONDS + 40
            report = self.work(run, seconds=SPARE_SECONDS + 40)
            left = limit - time.time()
            self.assertTrue(report["stopped"], run)
            # The clocks run on by themselves too.
            self.assertGreater(left, SPARE_SECONDS - 10, run)
            self.assertLess(left, SPARE_SECONDS + 15, run)

        ends_in_time("sweep")
        self.vendors.hangs = None
        clock.on += HOUR
        self.work("sweep")
        self.assertEqual({"submitted": 3}, self.states(batches))
        self.finish(batches)
        self.vendors.hangs = clock
        ends_in_time("poll")
        clock.on += HOUR
        ends_in_time("embed")
        self.assertEqual(([], []), (self.vectors(batches), self.vectors(calls)))

        # What the deadline cut is there for the next run, and none of it was a failure of the item's.
        self.vendors.hangs = None
        clock.on += HOUR
        self.work("poll")
        self.work("embed")
        self.assertEqual((3, 1), (len(self.vectors(batches)), len(self.vectors(calls))))
        self.assertEqual(([], []), (self.queued(batches), self.queued(calls)))

    def test_a_cluster_that_is_dead_for_good_is_told_after_hours_and_then_once_a_day(self):
        from conformance import library

        clock = self.clock()
        at_once, in_a_job, well = self.customer(), self.customer(), self.customer()
        self.memories(in_a_job, 1)
        self.work("sweep")
        self.finish(in_a_job)
        for customer in (at_once, in_a_job):
            self.away.add(self.host_of(customer))
        for customer in (at_once, well):
            self.save(library.versioned(customer, "instruction", "I-1", "Kettles", "Compare them."))
        told = []
        with self.assertLogs("services.index_rag", "WARNING") as logs:
            for hour in range(1, 37):
                clock.on += HOUR
                self.work("poll")
                self.work("embed")
                told += [hour] * int(self.counted("index_long_holds_total", code="MilvusException") - len(told))
        self.assertEqual(4, len(told), told)
        self.assertTrue(all(6 <= hour <= 10 for hour in told[:2]) and all(30 <= hour <= 34 for hour in told[2:]), told)
        self.assertEqual(0, self.counted("rag_items_parked_total"))
        for customer in (at_once, in_a_job, well):
            self.assertNotIn(customer, "".join(logs.output))
        self.assertEqual(4, sum(value for name, value, _ in self.metrics.written if name == "index_long_holds_total"))

    def test_nothing_is_bought_while_the_clusters_name_does_not_resolve(self):
        """A cluster that is gone, or a name server that is: no item's own fault, so none is given up."""
        from conformance import library
        from services import vector_db_endpoints

        clock, customer, down, look = self.clock(), self.customer(cluster=False), [True], socket.getaddrinfo
        host = "gone.example.com"
        self.put("CustomerVectorDBConfig", customerId=customer, vendor="ZILLIZ", endpoint=sealed(f"https://{host}"),
                 token=sealed("a token"))

        def resolve(name, *more, **how):
            if name != host:
                return look(name, *more, **how)
            if down[0]:
                raise socket.gaierror(socket.EAI_NONAME, "not known")
            return [(socket.AF_INET, socket.SOCK_STREAM, 6, "", ("34.120.1.1", 443))]

        def round_of_workers():
            for name in ("sweep", "poll", "embed"):
                self.work(name)
            self.finish(customer)
            clock.on += HOUR

        self._patch(mock.patch.object(vector_db_endpoints.socket, "getaddrinfo", resolve))
        self.memories(customer, 3)
        round_of_workers()
        self.save(library.versioned(customer, "instruction", "I-1", "Kettles", "Compare them."))
        for _ in range(10):
            round_of_workers()
        self.assertEqual("", self.vendors.saw(self.key_of(customer)))
        self.assertEqual({"pending": 4}, self.states(customer))
        self.assertEqual(["VectorDbEndpointRefused"], [row["code"] for row in self.queue(customer) if row["sk"] == "hold"])
        self.assertEqual(1, self.counted("index_long_holds_total", code="VectorDbEndpointRefused"))
        self.assertEqual(0, self.counted("rag_items_parked_total"))
        self.assertFalse([line for line in self.log.lines if host in line])

        down[0] = False
        for _ in range(4):
            round_of_workers()
        self.assertEqual((4, []), (len(self.vectors(customer)), self.queue(customer)))

    def test_every_aws_client_of_a_lambda_has_a_time_limit(self):
        code = """if True:
            import gc, sys
            import handlers.{0}
            import boto3
            from botocore.client import BaseClient
            boto3.client("dynamodb")
            from encoding_library.utils import vendor_keys
            vendor_keys._clients()
            clients = [client for client in gc.get_objects() if isinstance(client, BaseClient)]
            assert len(clients) > 5, len(clients)
            for client in clients:
                config = client.meta.config
                tries = config.retries["total_max_attempts"]
                assert tries * (config.connect_timeout + config.read_timeout) <= 30, (client, config.read_timeout, tries)
            """
        for handler in ("index_events_lambda", "index_workers_lambda"):
            with self.subTest(handler):
                done = subprocess.run([sys.executable, "-c", code.format(handler)], cwd=Path(__file__).parents[1],
                                      capture_output=True, text=True)
                self.assertEqual(0, done.returncode, done.stderr[-2000:])
