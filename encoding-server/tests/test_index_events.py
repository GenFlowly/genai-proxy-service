"""The index-events messages: the examples both sides read, and what is refused."""
import json
import unittest
from pathlib import Path

from services import index_events
from services.index_events import BadEvent, parse

EXAMPLES = json.loads((Path(__file__).parent / "fixtures" / "index_events.json").read_text())
# Every name a message may use. A field that could hold content is not one of them.
FIELDS = {"v", "event", "customerId", "kind", "itemKey", "parentKey", "pass", "after", "left", "occurredAt"}


class IndexEventsTest(unittest.TestCase):
    def test_every_example_is_read_and_written_again_as_it_was(self):
        for example in EXAMPLES["valid"]:
            with self.subTest(example["name"]):
                message = example["message"]
                event = parse(json.dumps(message))
                self.assertEqual((event.event, event.customer_id, event.kind, event.item_key, event.parent_key,
                                  event.run, event.after, event.left),
                                 (message["event"], message.get("customerId", ""), message.get("kind"), message.get("itemKey"),
                                  message.get("parentKey"), message.get("pass", 1), message.get("after"),
                                  message.get("left", False)))
                self.assertEqual(parse(event.body()), event)
                self.assertLessEqual(set(json.loads(event.body())), FIELDS)

    def test_there_is_an_example_of_every_event_and_kind_and_none_holds_content(self):
        valid = [example["message"] for example in EXAMPLES["valid"]]
        self.assertEqual({m["event"] for m in valid}, set(index_events._FIELDS))
        self.assertEqual({m["kind"] for m in valid if m["event"] == "upsert"}, set(index_events.KINDS))
        self.assertLessEqual({name for m in valid for name in m}, FIELDS)
        self.assertEqual({example["sender"] for example in EXAMPLES["valid"]}, {"proxy", "indexer", "embed"})

    def test_what_is_not_known_in_full_is_refused_by_a_code(self):
        for example in EXAMPLES["refused"]:
            with self.subTest(example["code"], message=example["message"]):
                with self.assertRaises(BadEvent) as refused:
                    parse(json.dumps(example["message"]))
                self.assertEqual(refused.exception.code, example["code"])
                self.assertEqual(str(refused.exception), example["code"])

    def test_a_body_that_is_no_message(self):
        for body in (None, "", "{", "[]", "3", '"upsert"'):
            with self.subTest(body), self.assertRaises(BadEvent) as refused:
                parse(body)
            self.assertEqual(refused.exception.code, "not_json")

    def test_a_key_may_hold_what_every_store_takes(self):
        for key in ("ключ-🫖", "a b", "MEM#1/2", "\x7f"):
            message = dict(EXAMPLES["valid"][1]["message"], itemKey=key)
            self.assertEqual(key, parse(json.dumps(message)).item_key)

    def test_a_time_is_the_same_moment_wherever_it_was_written(self):
        message = EXAMPLES["valid"][1]["message"]
        for at in ("2026-12-27T17:00:00Z", "2026-12-27T19:00:00+02:00"):
            self.assertEqual("2026-12-27T17:00:00+00:00", parse(json.dumps(dict(message, occurredAt=at))).occurred_at.isoformat())

    def test_a_key_longer_than_dynamodb_takes_is_refused(self):
        message = dict(EXAMPLES["valid"][1]["message"], itemKey="k" * 1025)
        with self.assertRaises(BadEvent):
            parse(json.dumps(message))


if __name__ == "__main__":
    unittest.main()
