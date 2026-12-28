"""The engine turn's rows on DynamoDB keep the proxy's keys and atomic set
updates (hosts/cloud/turn_store.py, UA-582). Run with
`python -m unittest tests.test_cloud_turn_store`."""
import unittest
from decimal import Decimal
from unittest.mock import MagicMock, patch

import turn_store
from turn_store import DynamoTurnStore


class CloudTurnStoreTest(unittest.TestCase):
    def setUp(self):
        self.tables = {}
        db = MagicMock()
        db.Table.side_effect = lambda name: self.tables.setdefault(name, MagicMock(name=name))
        db.meta.client.exceptions.ConditionalCheckFailedException = KeyError
        self.store = DynamoTurnStore(db)

    def test_a_message_is_keyed_by_conversation_and_its_floats_are_decimals(self):
        self.store.put_message("cust-1", {"conversationId": "c", "messageId": "m", "customerId": "cust-1",
                                          "costUsd": 0.5, "aiConfig": [{"aiVendor": "OPENAI", "model": "x"}]})
        item = self.tables["Message"].put_item.call_args.kwargs["Item"]
        self.assertEqual((item["conversationId"], item["messageId"]), ("c", "m"))
        self.assertEqual(item["costUsd"], Decimal("0.5"))
        self.assertIn("createdAt", item)

    def test_a_saved_message_is_named_on_its_owners_conversation_row_in_the_proxys_format(self):
        with patch.object(turn_store.time, "time", return_value=1766800000.5):
            self.store.put_message("cust-1", {"conversationId": "c", "messageId": "m"})
        call = self.tables["Conversation"].update_item.call_args.kwargs
        self.assertEqual(call["Key"], {"customerId": "cust-1", "conversationId": "c"})
        self.assertEqual(call["UpdateExpression"], "ADD #rm :e")
        self.assertEqual(call["ExpressionAttributeNames"]["#rm"], "recentMessages")
        self.assertEqual(call["ExpressionAttributeValues"], {":e": {"1766800000500\x1fm"}})
        self.assertEqual(call["ConditionExpression"], "attribute_exists(#cid)")

    def test_the_row_keeps_only_the_newest_messages_once_it_names_many(self):
        now = 1766800000000
        named = {f"{now - 60_000 + at}\x1fm{at}" for at in range(33)}
        update = self.store._conversations().update_item
        update.return_value = {"Attributes": {"recentMessages": named}}
        with patch.object(turn_store.time, "time", return_value=now / 1000):
            self.store.put_message("cust-1", {"conversationId": "c", "messageId": "m"})
        dropped = update.call_args.kwargs
        self.assertEqual(dropped["UpdateExpression"], "DELETE #rm :e")
        self.assertEqual(named - dropped["ExpressionAttributeValues"][":e"], {f"{now - 60_000 + at}\x1fm{at}" for at in range(17, 33)})

        update.reset_mock()
        update.return_value = {"Attributes": {"recentMessages": set(list(named)[:32])}}
        self.store.put_message("cust-1", {"conversationId": "c", "messageId": "m"})
        update.assert_called_once()

    def test_a_message_the_index_may_not_list_yet_stays_named_up_to_200(self):
        now = 1766800000000

        def left(young, old):
            entries = {f"{now - at}\x1fy{at}" for at in range(young)} | {f"{now - 60_000 - at}\x1fo{at}" for at in range(old)}
            return {e.partition("\x1f")[2] for e in entries - turn_store._surplus(entries, now)}

        self.assertEqual(left(20, 30), {f"y{at}" for at in range(20)})
        self.assertEqual(left(10, 30), {f"y{at}" for at in range(10)} | {f"o{at}" for at in range(6)})
        self.assertEqual(left(500, 0), {f"y{at}" for at in range(200)})

    def test_a_message_that_cant_be_named_on_the_row_is_still_saved(self):
        self.store._conversations().update_item.side_effect = RuntimeError("throttled")
        with self.assertLogs("turn_store", "WARNING"):
            self.store.put_message("cust-1", {"conversationId": "c", "messageId": "m"})
        self.tables["Message"].put_item.assert_called_once()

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

    def test_pending_runs_and_vendors_change_atomically(self):
        self.store.add_pending_run("cust-1", "c", "entry")
        self.store.remove_pending_run("cust-1", "c", "entry")
        self.store.touch_conversation("cust-1", "c", {"OPENAI"}, replied=True)
        calls = [c.kwargs for c in self.tables["Conversation"].update_item.call_args_list]
        self.assertEqual([c["UpdateExpression"] for c in calls],
                         ["ADD #pr :e", "DELETE #pr :e", "SET #ua = :now, #st = :now ADD #v :vendors"])
        self.assertTrue(all(c["Key"] == {"customerId": "cust-1", "conversationId": "c"} for c in calls))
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
