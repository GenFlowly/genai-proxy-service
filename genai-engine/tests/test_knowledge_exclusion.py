"""
Knowledge search vs. what is already in the prompt (context plan §5):

  * the exchanges sent verbatim (and the ones they were forked from) never
    come back as hits, and the answer doesn't shrink for it (tests/test_unified_tools.py),
  * scope "this_conversation" searches only this conversation's exchanges
    and those of the conversations it was forked from,
  * two hits with the same text (a fork's copy and its source) come back once,
  * notes and emails are not promised to the model.

Run with `python -m unittest tests.test_knowledge_exclusion`.
"""
import unittest
from unittest.mock import AsyncMock, MagicMock, patch

from graph import visibility
from graph.knowledge_tool import SearchKnowledgeBaseTool
from graph.visibility import conversation_lineage, unique_texts
from graph_tools.base import ToolContext


def _hit(hit_id, text, score, message_key=None, conversation_key="C1"):
    entity = {"note_value": text, "conversation_key": conversation_key}
    if message_key:
        entity["message_key"] = message_key
    return {"id": hit_id, "distance": score, "entity": entity}


class PromiseTests(unittest.TestCase):
    def test_the_model_is_not_told_of_notes_and_emails(self):
        from voice.graph_tool import KNOWLEDGE_TOOL

        for words in (SearchKnowledgeBaseTool.description, KNOWLEDGE_TOOL["description"]):
            self.assertNotRegex(words, r"(?i)\b(notes?|e-?mails?)\b")


class UniqueTextsTests(unittest.TestCase):
    def test_a_fork_copy_and_its_source_come_back_once(self):
        results = [
            _hit("orig_0", "User: what trams?\nAssistant: line 28", 0.81, message_key="orig", conversation_key="P"),
            _hit("note", "unrelated", 0.7),
            _hit("copy_0", "user: what trams?  assistant: LINE 28", 0.83, message_key="copy", conversation_key="F"),
        ]
        kept = unique_texts(results)
        self.assertEqual(["note", "copy_0"], [r["id"] for r in kept])

    def test_hits_without_text_are_kept(self):
        results = [{"id": "x", "distance": 0.5, "entity": {}}, {"id": "y", "distance": 0.6, "entity": {}}]
        self.assertEqual(results, unique_texts(results))


class BatchReadTests(unittest.TestCase):
    def test_keys_the_table_left_are_asked_again_and_a_row_is_never_just_missing(self):
        asked = {"Conversation": {"Keys": [{"id": "b"}]}}
        table = MagicMock()
        table.batch_get_item.side_effect = [{"Responses": {"Conversation": [{"id": "a"}]}, "UnprocessedKeys": asked},
                                            {"Responses": {"Conversation": [{"id": "b"}]}}]
        with patch.object(visibility.time, "sleep"):
            self.assertEqual(visibility._batch_get(table, "Conversation", [{"id": "a"}, {"id": "b"}], "id", {}), [{"id": "a"}, {"id": "b"}])
            self.assertEqual(table.batch_get_item.call_args.kwargs["RequestItems"], asked)
            table.batch_get_item.side_effect = lambda **_: {"UnprocessedKeys": asked}
            with self.assertRaises(RuntimeError):
                visibility._batch_get(table, "Conversation", [{"id": "b"}], "id", {})


class ConversationLineageTests(unittest.TestCase):
    def test_follows_the_fork_parents_the_customer_owns(self):
        rows = {("CU1", "F2"): {"parentConversationId": "F1"}, ("CU1", "F1"): {"parentConversationId": "ROOT"}, ("CU1", "ROOT"): {}}
        table = MagicMock()
        table.get_item.side_effect = lambda Key, **_: {"Item": rows[(Key["customerId"], Key["conversationId"])]} \
            if (Key["customerId"], Key["conversationId"]) in rows else {}
        ddb = MagicMock()
        ddb.Table.return_value = table

        self.assertEqual(["F2", "F1", "ROOT"], conversation_lineage("CU1", "F2", dynamodb=ddb))
        self.assertEqual(["X"], conversation_lineage("CU1", "X", dynamodb=ddb))

    def test_a_parent_loop_ends(self):
        table = MagicMock()
        table.get_item.side_effect = lambda Key, **_: {"Item": {"parentConversationId": "A" if Key["conversationId"] == "B" else "B"}}
        ddb = MagicMock()
        ddb.Table.return_value = table
        self.assertEqual(["A", "B"], conversation_lineage("CU1", "A", dynamodb=ddb))


class KnowledgeToolScopeTests(unittest.IsolatedAsyncioTestCase):
    async def _run(self, args, window):
        context = ToolContext(customer_id="CU1", store=None)
        if window is not None:
            context.runtime["context_window"] = window
        search = AsyncMock(return_value=[])
        with (
            patch("graph.nodes.retrieval.search_knowledge", search),
            patch("graph.visibility.conversation_lineage", return_value=["C1", "PARENT"]) as lineage,
        ):
            out = await SearchKnowledgeBaseTool().run(args, context)
        return out, search, lineage

    async def test_the_prompts_exchanges_are_excluded_from_every_search(self):
        _, search, lineage = await self._run({"query": "trams"}, {"conversation_id": "C1", "exclude_message_ids": ["a9", "orig-a9"]})
        self.assertEqual({"a9", "orig-a9"}, search.await_args.kwargs["exclude_message_ids"])
        self.assertIsNone(search.await_args.kwargs["conversation_keys"])
        lineage.assert_not_called()

    async def test_this_conversation_scopes_to_the_conversation_and_its_fork_parents(self):
        _, search, lineage = await self._run(
            {"query": "trams", "scope": "this_conversation"}, {"conversation_id": "C1", "exclude_message_ids": ["a9"]}
        )
        lineage.assert_called_once_with("CU1", "C1")
        self.assertEqual(["C1", "PARENT"], search.await_args.kwargs["conversation_keys"])

    async def test_this_conversation_without_a_conversation_says_so(self):
        out, search, _ = await self._run({"query": "trams", "scope": "this_conversation"}, None)
        search.assert_not_awaited()
        self.assertIn("no earlier exchanges", out.content)

    async def test_without_a_window_nothing_is_excluded(self):
        _, search, _ = await self._run({"query": "trams"}, None)
        self.assertEqual(set(), search.await_args.kwargs["exclude_message_ids"])


if __name__ == "__main__":
    unittest.main()
