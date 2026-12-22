"""
read_conversation_turn: the exact words of an earlier turn, resolved through
the turns map the proxy sent with the pinned snapshot.

Run with `python -m unittest tests.test_conversation_turn_tool`.

Pinned here:
  * the model names a turn (3 or "T3"), never a message; the ids come from
    context_window.turns and the rows are read in the run's conversation,
  * a row written by someone other than the run's customer or the
    conversation's authors, or missing from the conversation, is refused,
  * long texts are capped,
  * every failure is a message the model can act on — run() never raises.
"""
import asyncio
import unittest
from unittest.mock import patch

from graph import conversation_turn_tool
from graph.conversation_turn_tool import MAX_MESSAGE_CHARS, ReadConversationTurnTool
from graph_tools.base import ToolContext


def _context(window=None, customer="CU1") -> ToolContext:
    context = ToolContext(customer_id=customer, store=None)
    if window is not None:
        context.runtime["context_window"] = window
    return context


_WINDOW = {
    "conversation_id": "C1",
    "exclude_message_ids": ["a5"],
    "turns": {"1": {"user": "u1", "reply": "a1"}, "2": {"user": "u2", "reply": "a2"}, "5": {"user": "u5", "reply": "a5"}},
    "authors": ["CU1", "CU2"],
    "pinned_turn": 2,
}


def _row(message_id, text, customer="CU1", conversation="C1"):
    return {"messageId": message_id, "conversationId": conversation, "customerId": customer, "text": text}


class ReadConversationTurnTests(unittest.TestCase):
    def _run(self, args, rows=None, window=_WINDOW, customer="CU1", error=None):
        reads = []

        def read(conversation_id, message_ids, dynamodb=None):
            reads.append((conversation_id, list(message_ids)))
            if error:
                raise error
            return {row["messageId"]: row for row in (rows or [])}

        with patch.object(conversation_turn_tool, "_read_messages", side_effect=read):
            out = asyncio.run(ReadConversationTurnTool().run(args, _context(window, customer)))
        return out, reads

    def test_reads_the_turns_messages_from_the_runs_conversation(self):
        out, reads = self._run({"t": 1}, rows=[_row("u1", "Budget is 2000 EUR, flights only"), _row("a1", "Noted: 2000 EUR.")])

        self.assertEqual([("C1", ["u1", "a1"])], reads)
        self.assertIn("Turn T1 of this conversation, word for word:", out.content)
        self.assertIn("User:\nBudget is 2000 EUR, flights only", out.content)
        self.assertIn("Assistant:\nNoted: 2000 EUR.", out.content)
        self.assertNotIn("also in the conversation above", out.content)

    def test_accepts_the_turn_as_the_snapshot_tags_it(self):
        out, reads = self._run({"t": "T2"}, rows=[_row("u2", "q"), _row("a2", "a")])
        self.assertEqual([("C1", ["u2", "a2"])], reads)
        self.assertIn("Turn T2", out.content)

    def test_a_verbatim_turn_says_it_is_in_the_conversation_already(self):
        out, _ = self._run({"t": 5}, rows=[_row("u5", "q"), _row("a5", "a")])
        self.assertIn("also in the conversation above", out.content)

    def test_a_turn_outside_the_map_names_the_turns_there_are(self):
        out, reads = self._run({"t": 9})
        self.assertEqual([], reads)
        self.assertIn("There is no turn 9", out.content)
        self.assertIn("T1–T5", out.content)

    def test_another_customers_message_is_refused(self):
        out, _ = self._run({"t": 1}, rows=[_row("u1", "secret", customer="CU9"), _row("a1", "a")])
        self.assertIn("can't be read", out.content)
        self.assertNotIn("secret", out.content)

    def test_a_conversation_author_other_than_the_caller_may_be_read(self):
        out, _ = self._run({"t": 1}, rows=[_row("u1", "from the owner", customer="CU2"), _row("a1", "a")])
        self.assertIn("from the owner", out.content)

    def test_a_message_not_in_this_conversation_is_refused(self):
        out, _ = self._run({"t": 1}, rows=[_row("a1", "a")])
        self.assertIn("can't be read", out.content)
        out, _ = self._run({"t": 1}, rows=[_row("u1", "elsewhere", conversation="C2"), _row("a1", "a")])
        self.assertIn("can't be read", out.content)

    def test_long_texts_are_capped(self):
        out, _ = self._run({"t": 1}, rows=[_row("u1", "x" * (MAX_MESSAGE_CHARS + 500)), _row("a1", "a")])
        self.assertIn("[… 500 more characters not shown]", out.content)
        self.assertLess(len(out.content), MAX_MESSAGE_CHARS + 300)

    def test_without_a_snapshot_there_is_nothing_to_read(self):
        out, reads = self._run({"t": 1}, window=None)
        self.assertEqual([], reads)
        self.assertIn("every turn is in the conversation as written", out.content)
        out, _ = self._run({"t": 1}, window={"conversation_id": "C1", "exclude_message_ids": ["a1"]})
        self.assertIn("every turn is in the conversation as written", out.content)

    def test_a_read_failure_degrades_to_a_message(self):
        out, _ = self._run({"t": 1}, error=RuntimeError("throttled"))
        self.assertIn("could not be read right now", out.content)

    def test_the_rows_are_read_by_key_in_the_message_table(self):
        class FakeDynamo:
            def __init__(self):
                self.requests = []

            def batch_get_item(self, RequestItems):
                self.requests.append(RequestItems)
                return {"Responses": {"Message": [_row("u1", "q")]}, "UnprocessedKeys": {}}

        ddb = FakeDynamo()
        rows = conversation_turn_tool._read_messages("C1", ["u1", "a1", "u1"], dynamodb=ddb)

        self.assertEqual({"u1"}, set(rows))
        keys = ddb.requests[0]["Message"]["Keys"]
        self.assertEqual([{"conversationId": "C1", "messageId": "u1"}, {"conversationId": "C1", "messageId": "a1"}], keys)


if __name__ == "__main__":
    unittest.main()
