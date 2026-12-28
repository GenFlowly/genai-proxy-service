"""The engine turn's rows on DynamoDB keep the proxy's keys and atomic set
updates (hosts/cloud/turn_store.py, UA-582). Run with
`python -m unittest tests.test_cloud_turn_store`."""
import unittest
from decimal import Decimal
from unittest.mock import MagicMock, patch

import turn_store
from botocore.exceptions import ClientError
from turn_semantics.turn import TurnRefused
from turn_store import DynamoTurnStore

LIVE_ROW = "attribute_exists(#cid) AND attribute_not_exists(#aa)"


def cancelled(*reasons):
    return ClientError({"Error": {"Code": "TransactionCanceledException", "Message": "cancelled"},
                        "CancellationReasons": [{"Code": r} for r in reasons]}, "TransactWriteItems")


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

    def test_a_write_that_met_another_on_the_same_row_is_made_again(self):
        self.write.side_effect = [cancelled("TransactionConflict", "None"), None]
        self.store.put_message("cust-1", {"conversationId": "c", "messageId": "m"})
        self.assertEqual(self.write.call_count, 2)

        conflict = ClientError({"Error": {"Code": "TransactionConflictException", "Message": "m"}}, "UpdateItem")
        update = self.store._conversations().update_item
        update.side_effect = [conflict, None]
        self.store.add_pending_run("cust-1", "c", "entry")
        self.assertEqual(update.call_count, 2)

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
