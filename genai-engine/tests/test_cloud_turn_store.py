"""The engine turn's rows on DynamoDB keep the proxy's keys and atomic set
updates (hosts/cloud/turn_store.py, UA-582). Run with
`python -m unittest tests.test_cloud_turn_store`."""
import json
import threading
import unittest
from decimal import Decimal
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from types import SimpleNamespace
from unittest.mock import MagicMock, patch

import turn_store
from botocore.exceptions import ClientError, ReadTimeoutError
from turn_semantics import turn as turns
from turn_semantics.turn import TurnRefused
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

    def test_every_try_and_pause_of_a_save_fits_into_the_streams_wait(self):
        """By a clock of its own: each try takes `took` seconds, and every pause is the longest there is."""
        with patch.dict("os.environ"):
            for name in ("TURN_SAVE_CONNECT_TIMEOUT_SEC", "TURN_SAVE_READ_TIMEOUT_SEC"):
                turn_store.os.environ.pop(name, None)
            config = turn_store._reply_config()
            self.assertEqual(config.retries["total_max_attempts"], 1)
            slowest = config.connect_timeout + config.read_timeout
            for took, failure, least in ((slowest, ReadTimeoutError(endpoint_url="https://dynamodb"), 2),
                                         (0.4, cancelled("ThrottlingError", "None"), 4), (0.0, cancelled("ThrottlingError", "None"), 7)):
                with self.subTest(took=took):
                    now, tries = [100.0], []

                    def pass_time(seconds):
                        now[0] += seconds

                    def write(**_):
                        tries.append(now[0])
                        # The last try is as slow as a try can be.
                        pass_time(slowest if now[0] - 100 >= turn_store._REPLY_SEC - slowest else took)
                        raise failure

                    db = MagicMock()
                    db.meta.client.transact_write_items.side_effect = write
                    clock = SimpleNamespace(monotonic=lambda: now[0], sleep=pass_time)
                    with patch.object(turn_store, "time", clock), patch.object(turn_store.random, "uniform", lambda low, high: high), \
                            self.assertRaises(type(failure)):
                        DynamoTurnStore(db).put_message("cust-1", self.REPLY)
                    self.assertGreaterEqual(len(tries), least)
                    self.assertLess(now[0] - 100 + turns.RATES_WAIT_SEC, turns.SAVE_WAIT_SEC)

    def _assert_one_write(self, requests):
        self.assertGreater(len(requests), 1)
        self.assertEqual(len({json.dumps(r, sort_keys=True) for r in requests}), 1, "the same write under the same token")
        self.assertTrue(requests[0]["ClientRequestToken"])

    def test_a_save_that_met_a_busy_table_is_made_again_under_its_token(self):
        for first in (self.CANCELLED, self.BUSY):
            store, requests = self._database(first, {})
            with patch.object(turn_store.time, "sleep"):
                store.put_message("cust-1", self.REPLY)
            self.assertEqual(len(requests), 2)
            self._assert_one_write(requests)

    def test_two_saves_have_two_tokens(self):
        store, requests = self._database({})
        for _ in range(2):
            store.put_message("cust-1", self.REPLY)
        self.assertNotEqual(*(r["ClientRequestToken"] for r in requests))

    def test_a_database_that_stays_busy_or_never_answers_fails_the_save(self):
        for answer, failure in ((self.CANCELLED, ClientError), (self.BUSY, ClientError), (None, ReadTimeoutError)):
            store, requests = self._database(answer)
            with patch.object(turn_store.time, "sleep"), self.assertRaises(failure):
                store.put_message("cust-1", self.REPLY)
            self._assert_one_write(requests)

    def test_prices_are_asked_for_again_too_and_then_given_up(self):
        price = {"Item": {"aiVendor": {"S": "OPENAI"}, "model": {"S": "x"}, "inputCostPerMTok": {"N": "2"}}}
        store, requests = self._database(self.BUSY, price)
        with patch.object(turn_store.time, "sleep"):
            self.assertEqual(store.catalog_rates("OPENAI", "x"), {"input": 2.0})
            self.assertEqual(len(requests), 2)
            store, requests = self._database(None)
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
        sleep = patch.object(turn_store.time, "sleep")
        self.sleep = sleep.start()
        self.addCleanup(sleep.stop)

    def test_a_message_is_keyed_by_conversation_and_its_floats_are_decimals(self):
        self.store.put_message("cust-1", {"conversationId": "c", "messageId": "m", "customerId": "cust-1",
                                          "costUsd": 0.5, "aiConfig": [{"aiVendor": "OPENAI", "model": "x"}]})
        put = self.write.call_args.kwargs["TransactItems"][1]["Put"]
        item = put["Item"]
        self.assertEqual((put["TableName"], item["conversationId"], item["messageId"]), ("Message", "c", "m"))
        self.assertEqual(item["costUsd"], Decimal("0.5"))
        self.assertIn("createdAt", item)

    def test_a_message_is_stored_only_with_a_live_row_of_its_accounts_conversation(self):
        self.store.put_message("cust-1", {"conversationId": "c", "messageId": "m", "customerId": "cust-1"})
        check = self.write.call_args.kwargs["TransactItems"][0]["ConditionCheck"]
        self.assertEqual((check["TableName"], check["Key"], check["ConditionExpression"], check["ExpressionAttributeNames"]),
                         ("Conversation", {"customerId": "cust-1", "conversationId": "c"}, LIVE_ROW,
                          {"#cid": "conversationId", "#aa": "archivedAt"}))
        self.assertNotIn("Message", [name for name, t in self.tables.items() if t.put_item.called])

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
        update.side_effect = [conflict, None]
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
        self.write.side_effect = cancelled("ThrottlingError", "None")
        with self.assertRaises(ClientError):
            self.store.put_message("cust-1", {"conversationId": "c", "messageId": "m", "role": "assistant"})
        self.write.side_effect = cancelled("TransactionConflict", "None")
        with self.assertRaises(ClientError):
            self.store.put_message("cust-1", {"conversationId": "c", "messageId": "m", "role": "assistant"})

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
