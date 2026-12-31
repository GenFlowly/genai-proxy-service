"""The engine turn's rows on DynamoDB keep the proxy's keys and atomic set
updates (hosts/cloud/turn_store.py, UA-582). Run with
`python -m unittest tests.test_cloud_turn_store`."""
import asyncio
import json
import threading
import unittest
from concurrent.futures import ThreadPoolExecutor
from decimal import Decimal
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from types import SimpleNamespace
from unittest.mock import MagicMock, patch

import turn_store
from botocore.exceptions import ClientError, ReadTimeoutError
from turn_semantics import turn as turns
from turn_semantics.turn import NewerReplyStored, TurnRefused
from turn_store import DynamoTurnStore

LIVE_ROW = "attribute_exists(#cid) AND attribute_not_exists(#aa)"


def cancelled(*reasons):
    return ClientError({"Error": {"Code": "TransactionCanceledException", "Message": "cancelled"},
                        "CancellationReasons": [{"Code": r} for r in reasons]}, "TransactWriteItems")


class ReplyClientTest(unittest.TestCase):
    """What a finished reply waits for is answered within the wait its stream grants (UA-853)."""

    REPLY = {"conversationId": "c", "messageId": "m", "customerId": "cust-1", "role": "assistant"}

    BUSY = {"__type": "com.amazonaws.dynamodb.v20120810#ThrottlingException", "message": "Slow down"}
    CANCELLED = {"__type": "com.amazonaws.dynamodb.v20120810#TransactionCanceledException", "Message": "cancelled",
                 "CancellationReasons": [{"Code": "None"}, {"Code": "ThrottlingError"}]}

    def _database(self, *answers):
        """A store against a database that gives `answers`, the last one again and again, None for no answer; and the requests."""
        requests, over = [], threading.Event()

        class Handler(BaseHTTPRequestHandler):
            def do_POST(self):
                requests.append(json.loads(self.rfile.read(int(self.headers["Content-Length"]))))
                answer = answers[min(len(requests), len(answers)) - 1]
                if answer is None:
                    over.wait(10)
                    return
                body = json.dumps(answer).encode()
                self.send_response(400 if "__type" in answer else 200)
                self.send_header("Content-Type", "application/x-amz-json-1.0")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

            def log_message(self, *args):
                pass

        server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        serving = threading.Thread(target=server.serve_forever, daemon=True)
        serving.start()
        for step in (serving.join, server.server_close, server.shutdown, over.set):
            self.addCleanup(step)
        env = patch.dict("os.environ", {
            "AWS_ENDPOINT_URL_DYNAMODB": f"http://127.0.0.1:{server.server_port}", "AWS_ACCESS_KEY_ID": "local",
            "AWS_SECRET_ACCESS_KEY": "local", "AWS_REGION": "us-east-1", "TURN_SAVE_READ_TIMEOUT_SEC": "0.2"})
        env.start()
        self.addCleanup(env.stop)
        return DynamoTurnStore(), requests

    SILENT = ReadTimeoutError(endpoint_url="https://dynamodb")
    THROTTLED = cancelled("ThrottlingError", "None")

    def _given_up_after(self, item, took, failure):
        """The seconds, by a clock of its own, that a save goes on for while every try takes `took` and fails, the last one as
        long as a try can; and its error."""
        config = turn_store._reply_config()
        slowest = config.connect_timeout + config.read_timeout
        now = [100.0]

        def pass_time(seconds):
            now[0] += seconds

        def write(**_):
            pass_time(slowest if now[0] - 100 >= turn_store._WAITED_SEC - slowest - 1e-6 else took or slowest)
            raise failure

        db = MagicMock()
        db.meta.client.transact_write_items.side_effect = write
        clock = SimpleNamespace(monotonic=lambda: now[0], sleep=pass_time, time=lambda: now[0])
        error = None
        with patch.object(turn_store, "time", clock), patch.object(turn_store.random, "uniform", lambda *ends: max(ends)):
            try:
                DynamoTurnStore(db).put_message("cust-1", item)
            except Exception as e:
                error = e
        return now[0] - 100, error

    def _with_the_usual_timeouts(self):
        env = patch.dict("os.environ")
        env.start()
        self.addCleanup(env.stop)
        for name in ("TURN_SAVE_CONNECT_TIMEOUT_SEC", "TURN_SAVE_READ_TIMEOUT_SEC"):
            turn_store.os.environ.pop(name, None)

    def test_what_a_turn_waits_for_is_over_in_time(self):
        self._with_the_usual_timeouts()
        self.assertEqual(turn_store._reply_config().retries["total_max_attempts"], 1)
        config = turn_store._reply_config()
        for took, failure in ((0.005, self.THROTTLED), (0.4, self.THROTTLED), (None, self.SILENT)):
            with self.subTest(took=took, failure=type(failure).__name__):
                seconds, error = self._given_up_after({**self.REPLY, "role": "user"}, took, failure)
                self.assertIs(error, failure)
                self.assertLess(seconds, turns.SAVE_WAIT_SEC - turns.RATES_WAIT_SEC)
                seconds, error = self._given_up_after(self.REPLY, took, failure)
                self.assertIsInstance(error, turns.StoreAway)
                self.assertIs(error.__cause__, failure)
                self.assertLess(seconds, config.connect_timeout + config.read_timeout + 0.01, "a reply is tried once per call")

    def _assert_one_write(self, requests):
        self.assertGreater(len(requests), 1)
        self.assertEqual(len({json.dumps(r, sort_keys=True) for r in requests}), 1, "the same write under the same token")
        self.assertTrue(requests[0]["ClientRequestToken"])

    AT = "2026-12-28T10:00:00.000001Z"

    def test_the_same_reply_again_is_the_same_write_under_its_token(self):
        for first in (self.CANCELLED, self.BUSY, None):
            store, requests = self._database(first, {})
            with self.assertRaises(turns.StoreAway):
                store.put_message("cust-1", self.REPLY, at=self.AT)
            self.assertEqual(len(requests), 1)
            store.put_message("cust-1", self.REPLY, at=self.AT)
            self.assertEqual(len(requests), 2)
            self._assert_one_write(requests)

    def test_a_prompt_that_met_a_busy_table_is_made_again_under_its_token(self):
        store, requests = self._database(self.CANCELLED, {})
        with patch.object(turn_store.time, "sleep"):
            store.put_message("cust-1", {**self.REPLY, "role": "user"})
        self._assert_one_write(requests)

    def test_two_replies_have_two_tokens(self):
        store, requests = self._database({})
        store.put_message("cust-1", self.REPLY, at=self.AT)
        for reply, at in (({**self.REPLY, "messageId": "m2"}, self.AT), (self.REPLY, self.AT.replace("1Z", "2Z")), (self.REPLY, None)):
            store.put_message("cust-1", reply, at=at)
        self.assertEqual(len({r["ClientRequestToken"] for r in requests}), 4)

    def test_a_pending_run_is_marked_or_refused_while_its_turn_waits(self):
        """The run starts after it, and whoever waits longer than the proxy does has the turn run twice."""
        store, requests = self._database(self.BUSY, {})
        with patch.object(turn_store.time, "sleep"):
            store.add_pending_run("cust-1", "c", "entry")
        self.assertEqual(len(requests), 2)
        for answer, failure in ((self.BUSY, ClientError), (None, ReadTimeoutError)):
            store, requests = self._database(answer)
            with patch.object(turn_store, "_WAITED_SEC", 1.5), self.assertRaises(failure):
                store.add_pending_run("cust-1", "c", "entry")
            self.assertGreater(len(requests), 1)
        store, _ = self._database({"__type": "com.amazonaws.dynamodb.v20120810#ConditionalCheckFailedException", "message": "gone"})
        store.add_pending_run("cust-1", "c", "entry")

    def test_prices_are_asked_for_again_too_and_then_given_up(self):
        price = {"Item": {"aiVendor": {"S": "OPENAI"}, "model": {"S": "x"}, "inputCostPerMTok": {"N": "2"}}}
        store, requests = self._database(self.BUSY, price)
        with patch.object(turn_store.time, "sleep"):
            self.assertEqual(store.catalog_rates("OPENAI", "x"), {"input": 2.0})
            self.assertEqual(len(requests), 2)
        store, requests = self._database(None)
        with patch.object(turn_store, "_WAITED_SEC", 1.5):
            self.assertIsNone(store.catalog_rates("OPENAI", "x"))
        self.assertGreater(len(requests), 1)

    def test_usage_keeps_the_patient_client(self):
        store = DynamoTurnStore(MagicMock())
        store._reply_dynamodb = MagicMock()
        store.add_usage("cust-1", [{"key": "2026-12-28#llm#OPENAI#x", "vendor": "OPENAI", "model": "x", "add": {"inputTokens": 1}}])
        store._dynamodb.Table.return_value.update_item.assert_called_once()
        store._reply_dynamodb.Table.assert_not_called()

    def test_usage_is_added_by_one_call(self):
        store = DynamoTurnStore(MagicMock())
        add = store._dynamodb.Table.return_value.update_item
        add.side_effect = ClientError({"Error": {"Code": "ThrottlingException", "Message": "m"}}, "UpdateItem")
        with self.assertRaises(ClientError):
            store.add_usage("cust-1", [{"key": "2026-12-28#llm#OPENAI#x", "vendor": "OPENAI", "model": "x", "add": {"inputTokens": 1}}])
        add.assert_called_once()


class SaveThreadsTest(unittest.IsolatedAsyncioTestCase):
    async def test_a_reply_is_saved_while_other_writes_hold_every_thread_of_the_loop(self):
        asyncio.get_running_loop().set_default_executor(ThreadPoolExecutor(max_workers=1))
        answered = threading.Event()
        self.addCleanup(answered.set)
        other = asyncio.create_task(asyncio.to_thread(answered.wait, 10))
        await asyncio.sleep(0)
        store = DynamoTurnStore(MagicMock())
        self.addCleanup(store.save_threads.shutdown)
        turn = turns.Turn("r1", "cust-1", "c", "m", "r", "OPENAI", "x", "REACT_APP", None)
        turn.ended_at = ReplyClientTest.AT
        await asyncio.wait_for(turns._save(store, turn, ReplyClientTest.REPLY), 5)
        put = store._dynamodb.meta.client.transact_write_items.call_args.kwargs["TransactItems"][1]["Put"]
        self.assertEqual((put["Item"]["createdAt"], put["ExpressionAttributeValues"]), (turn.ended_at, {":own": turn.ended_at}))
        self.assertFalse(other.done())
        answered.set()
        await other


class CloudTurnStoreTest(unittest.TestCase):
    def setUp(self):
        self.tables = {}

        def table(name):
            if name not in self.tables:
                self.tables[name] = MagicMock()
                self.tables[name].name = name
            return self.tables[name]

        db = MagicMock()
        db.Table.side_effect = table
        db.meta.client.exceptions.ConditionalCheckFailedException = KeyError
        self.write = db.meta.client.transact_write_items
        self.s3 = MagicMock()
        self.store = DynamoTurnStore(db, self.s3)
        self.now = 100.0
        self.wall = 1766800000.0
        clock = patch.object(turn_store, "time", SimpleNamespace(monotonic=lambda: self.now, sleep=self._pass_time, time=lambda: self.wall))
        clock.start()
        self.addCleanup(clock.stop)

    def _pass_time(self, seconds):
        self.now += seconds

    def test_a_message_is_keyed_by_conversation_and_its_floats_are_decimals(self):
        self.store.put_message("cust-1", {"conversationId": "c", "messageId": "m", "customerId": "cust-1",
                                          "costUsd": 0.5, "aiConfig": [{"aiVendor": "OPENAI", "model": "x"}]})
        put = self.write.call_args.kwargs["TransactItems"][1]["Put"]
        item = put["Item"]
        self.assertEqual((put["TableName"], item["conversationId"], item["messageId"]), ("Message", "c", "m"))
        self.assertEqual(item["costUsd"], Decimal("0.5"))
        self.assertIn("createdAt", item)

    def test_a_message_is_stored_with_its_name_on_its_owners_live_conversation_row_in_the_proxys_format(self):
        self.store.put_message("cust-1", {"conversationId": "c", "messageId": "m", "customerId": "cust-1"}, at="2025-12-27T01:46:40.500000Z")
        self.write.assert_called_once()
        self.assertEqual(self.write.call_args.kwargs["TransactItems"][0], {"Update": {
            "TableName": "Conversation", "Key": {"customerId": "cust-1", "conversationId": "c"},
            "UpdateExpression": "ADD #rm :e", "ConditionExpression": LIVE_ROW,
            "ExpressionAttributeNames": {"#cid": "conversationId", "#aa": "archivedAt", "#rm": "recentMessages"},
            "ExpressionAttributeValues": {":e": {"1766800000500\x1fm"}}}})
        self.assertEqual([name for name, t in self.tables.items() if t.put_item.called or t.update_item.called], [])

    def test_the_row_keeps_only_the_newest_messages_once_it_names_many(self):
        now = 1766800000000
        named = {f"{now - 60_000 + at}\x1fm{at}" for at in range(33)}
        update = self.store._conversations().update_item
        update.return_value = {"Attributes": {"recentMessages": named}}
        self.wall = now / 1000
        self.store.touch_conversation("cust-1", "c", {"OPENAI"}, replied=True)
        touched, dropped = (c.kwargs for c in update.call_args_list)
        self.assertEqual((touched["ReturnValues"], dropped["UpdateExpression"], dropped["ConditionExpression"]), ("ALL_NEW", "DELETE #rm :e", LIVE_ROW))
        self.assertEqual(named - dropped["ExpressionAttributeValues"][":e"], {f"{now - 60_000 + at}\x1fm{at}" for at in range(17, 33)})

        update.reset_mock()
        update.return_value = {"Attributes": {"recentMessages": set(list(named)[:32])}}
        self.store.touch_conversation("cust-1", "c", {"OPENAI"}, replied=True)
        update.assert_called_once()

    def test_a_message_the_index_may_not_list_yet_stays_named_up_to_200(self):
        now = 1766800000000

        def left(young, old):
            entries = {f"{now - at}\x1fy{at}" for at in range(young)} | {f"{now - 60_000 - at}\x1fo{at}" for at in range(old)}
            return {e.partition("\x1f")[2] for e in entries - turn_store._surplus(entries, now)}

        self.assertEqual(left(20, 30), {f"y{at}" for at in range(20)})
        self.assertEqual(left(10, 30), {f"y{at}" for at in range(10)} | {f"o{at}" for at in range(6)})
        self.assertEqual(left(500, 0), {f"y{at}" for at in range(200)})

    def test_a_prompt_has_room_while_its_whole_row_fits_an_item_with_what_it_gets_later(self):
        def row(**fields):
            return {"conversationId": "c", "messageId": "", "customerId": "cust-1", "text": "", "sequence": 0,
                    "aiConfig": [{"aiVendor": "OPENAI", "model": "x", "maxTokens": 100}], **fields}

        most = 396 * 1024 - turn_store._stored_bytes(row())
        self.assertTrue(self.store.has_room_for(row(text="a" * most)))
        self.assertFalse(self.store.has_room_for(row(text="a" * (most + 1))))
        # Every field counts, and text counts in UTF-8.
        self.assertFalse(self.store.has_room_for(row(text="a" * (most // 2), toolResultsJson="b" * (most // 2 + 1))))
        self.assertTrue(self.store.has_room_for(row(text="é" * (most // 2))))
        self.assertFalse(self.store.has_room_for(row(text="é" * (most // 2 + 1))))

    def test_a_deleted_conversation_refuses_the_reply_and_its_files_expire(self):
        self.write.side_effect = cancelled("ConditionalCheckFailed", "None")
        reply = {"conversationId": "c", "messageId": "m", "customerId": "cust-1", "role": "assistant",
                 "attachments": [{"s3Key": "customers/cust-1/attachments/a"}, {"s3Key": "customers/cust-2/attachments/b"}]}
        with patch.dict("os.environ", {"ATTACHMENTS_BUCKET": "files"}), self.assertRaises(TurnRefused) as refused:
            self.store.put_message("cust-1", reply)
        self.assertEqual((refused.exception.status, refused.exception.code), (403, "CONVERSATION_DELETED"))
        self.s3.put_object_tagging.assert_called_once_with(
            Bucket="files", Key="customers/cust-1/attachments/a",
            Tagging={"TagSet": [{"Key": "retention", "Value": "scratch"}]})
        self.s3.put_object_tagging.reset_mock()
        with self.assertRaises(TurnRefused):
            self.store.put_message("cust-1", {**reply, "role": "user"})
        self.s3.put_object_tagging.assert_not_called()

    def test_a_reply_never_replaces_a_newer_one_with_its_id(self):
        reply = {"conversationId": "c", "messageId": "m", "customerId": "cust-1", "role": "assistant"}
        self.store.put_message("cust-1", reply)
        put = self.write.call_args.kwargs["TransactItems"][1]["Put"]
        self.assertEqual(put["ConditionExpression"], "attribute_not_exists(createdAt) OR createdAt <= :own")
        self.assertEqual(put["ExpressionAttributeValues"], {":own": put["Item"]["createdAt"]})
        self.store.put_message("cust-1", {**reply, "role": "user"})
        self.assertNotIn("ConditionExpression", self.write.call_args.kwargs["TransactItems"][1]["Put"])

    def test_the_time_of_a_stored_reply_is_told_to_its_account_only(self):
        read = self.store._messages().get_item
        read.return_value = {"Item": {"customerId": "cust-1", "createdAt": "2025-12-27T01:46:40.500000Z"}}
        self.assertEqual(self.store.reply_time("cust-1", "c", "m"), "2025-12-27T01:46:40.500000Z")
        self.assertEqual((read.call_args.kwargs["Key"], read.call_args.kwargs["ConsistentRead"]), ({"conversationId": "c", "messageId": "m"}, True))
        self.assertIsNone(self.store.reply_time("cust-2", "c", "m"))
        read.return_value = {}
        self.assertIsNone(self.store.reply_time("cust-1", "c", "m"))

    def test_a_reply_that_a_newer_one_overtook_is_not_kept_and_is_no_deletion(self):
        self.write.reset_mock()
        self.write.side_effect = cancelled("None", "ConditionalCheckFailed")
        with patch.dict("os.environ", {"ATTACHMENTS_BUCKET": "files"}), self.assertRaises(NewerReplyStored):
            self.store.put_message("cust-1", {"conversationId": "c", "messageId": "m", "role": "assistant",
                                              "attachments": [{"s3Key": "customers/cust-1/attachments/a"}]})
        self.write.assert_called_once()
        self.assertEqual(self.s3.put_object_tagging.call_args.kwargs["Key"], "customers/cust-1/attachments/a")

    def test_a_write_that_met_another_or_a_busy_table_is_made_again(self):
        for reasons in (("TransactionConflict", "None"), ("ThrottlingError", "None"), ("None", "ProvisionedThroughputExceeded"),
                        ("TransactionConflict", "ThrottlingError")):
            with self.subTest(reasons):
                self.write.reset_mock()
                self.write.side_effect = [cancelled(*reasons), None]
                self.store.put_message("cust-1", {"conversationId": "c", "messageId": "m"})
                self.assertEqual(self.write.call_count, 2)

        conflict = ClientError({"Error": {"Code": "TransactionConflictException", "Message": "m"}}, "UpdateItem")
        update = self.store._conversations().update_item
        update.side_effect = [conflict, {}]
        self.store.add_pending_run("cust-1", "c", "entry")
        self.assertEqual(update.call_count, 2)

    def test_a_write_refused_for_good_is_never_made_again(self):
        reply = {"conversationId": "c", "messageId": "m", "role": "assistant"}
        for passing in ("None", "TransactionConflict", "ThrottlingError", "ProvisionedThroughputExceeded"):
            for refused, failure in (("ConditionalCheckFailed", TurnRefused), ("ValidationError", ClientError), ("AReasonToCome", ClientError)):
                with self.subTest((passing, refused)):
                    self.write.reset_mock()
                    self.write.side_effect = cancelled(refused, passing)
                    with self.assertRaises(failure):
                        self.store.put_message("cust-1", reply)
                    self.write.assert_called_once()
        for error in (cancelled("None", "None"), cancelled(), ClientError({"Error": {"Code": "ValidationException"}}, "TransactWriteItems")):
            self.write.reset_mock()
            self.write.side_effect = error
            with self.assertRaises(ClientError):
                self.store.put_message("cust-1", reply)
            self.write.assert_called_once()

    def test_a_write_that_fails_for_another_reason_is_no_deletion(self):
        for reason in ("ThrottlingError", "TransactionConflict"):
            self.write.side_effect = cancelled(reason, "None")
            for role, failure in (("assistant", turns.StoreAway), ("user", ClientError)):
                with self.subTest((reason, role)), self.assertRaises(failure):
                    self.store.put_message("cust-1", {"conversationId": "c", "messageId": "m", "role": role})

    def test_pending_runs_and_vendors_change_atomically(self):
        self.store.add_pending_run("cust-1", "c", "entry")
        self.store.remove_pending_run("cust-1", "c", "entry")
        self.store.touch_conversation("cust-1", "c", {"OPENAI"}, replied=True)
        calls = [c.kwargs for c in self.tables["Conversation"].update_item.call_args_list]
        self.assertEqual([c["UpdateExpression"] for c in calls],
                         ["ADD #pr :e", "DELETE #pr :e", "SET #ua = :now, #st = :now ADD #v :vendors"])
        self.assertTrue(all(c["Key"] == {"customerId": "cust-1", "conversationId": "c"} for c in calls))
        self.assertTrue(all(c["ConditionExpression"] == LIVE_ROW for c in calls))
        self.assertEqual(calls[2]["ExpressionAttributeNames"]["#st"], "lastReplyAt")
        self.assertEqual(calls[2]["ExpressionAttributeValues"][":vendors"], {"OPENAI"})

    def test_the_cloud_leaves_the_title_to_the_proxys_title_agent(self):
        self.store.set_title("cust-1", "c", "Hello")
        self.assertNotIn("Conversation", self.tables)

    def test_usage_is_added_atomically_to_the_proxys_row(self):
        self.store.add_usage("cust-1", [{"key": "2026-12-23#llm#OPENAI#m", "vendor": "OPENAI", "model": "m",
                                         "add": {"requestCount": 1, "costUsd": 0.25}}])
        call = self.tables["CustomerAIUsage"].update_item.call_args.kwargs
        self.assertEqual(call["Key"], {"customerId": "cust-1", "usageDate": "2026-12-23#llm#OPENAI#m"})
        self.assertEqual(call["UpdateExpression"], "SET #cat = :cat, #ven = :ven, #d3 = :d3 ADD #a0 :a0, #a1 :a1")
        self.assertEqual(call["ExpressionAttributeValues"][":a1"], Decimal("0.25"))

    def test_the_catalog_rates_read_once_per_model(self):
        self.tables["AIModelCatalog"] = MagicMock()
        self.tables["AIModelCatalog"].get_item.return_value = {"Item": {"inputCostPerMTok": Decimal("1.5")}}
        self.assertEqual(self.store.catalog_rates("openai", "m"), {"input": 1.5})
        self.store.catalog_rates("OPENAI", "m")
        self.tables["AIModelCatalog"].get_item.assert_called_once_with(Key={"aiVendor": "OPENAI", "model": "m"})


if __name__ == "__main__":
    unittest.main()
