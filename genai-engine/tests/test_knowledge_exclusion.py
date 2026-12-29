"""
Knowledge search vs. what is already in the prompt (context plan §5):

  * the exchanges sent verbatim (and the ones they were forked from) never
    come back as hits; the search asks for that many more so the answer
    doesn't shrink,
  * scope "this_conversation" searches only this conversation's exchanges
    and those of the conversations it was forked from,
  * two hits with the same text (a fork's copy and its source) come back once,
  * the notes left in a vector DB are never searched, nor promised to the model.

Run with `python -m unittest tests.test_knowledge_exclusion`.
"""
import asyncio
import unittest
from unittest.mock import AsyncMock, MagicMock, patch

from graph.knowledge_tool import SearchKnowledgeBaseTool
from graph.visibility import conversation_lineage, unique_texts
from graph_tools.base import ToolContext


def _hit(hit_id, text, score, message_key=None, conversation_key="C1"):
    entity = {"note_value": text, "conversation_key": conversation_key}
    if message_key:
        entity["message_key"] = message_key
    return {"id": hit_id, "distance": score, "entity": entity}


class SearchKnowledgeExclusionTests(unittest.TestCase):
    def _search(self, hits, collections, **kwargs):
        from graph.nodes import retrieval

        client = MagicMock()
        client.search.return_value = [hits]
        with (
            patch.object(retrieval, "get_milvus_client", return_value=client),
            patch.object(retrieval, "_discover_collections", return_value={("voyage", "voyage-4-large"): collections}),
            patch.object(retrieval, "customer_embedding_model", return_value=MagicMock()),
            patch.object(retrieval, "create_embeddings", return_value=[{"vector": [0.1, 0.2]}]),
            patch.object(retrieval, "visible_results", side_effect=lambda customer_id, results: results),
        ):
            results = asyncio.run(retrieval.search_knowledge("CU1", "trams", 2, 0.5, {}, **kwargs))
        return results, client

    def test_exchanges_in_the_prompt_are_dropped_and_made_up_for(self):
        hits = [
            _hit("a9_0", "the previous turn", 0.99, message_key="a9"),
            _hit("f9_0", "the previous turn, forked copy", 0.98, message_key="orig-a9"),
            _hit("a2_0", "a folded turn", 0.90, message_key="a2"),
            _hit("a1_0", "another folded turn", 0.80, message_key="a1"),
        ]
        results, client = self._search(hits, ["conversation_voyage_4_large"], exclude_message_ids={"a9", "orig-a9"})

        self.assertEqual(["a2_0", "a1_0"], [r["id"] for r in results])
        self.assertEqual(2 + 4, client.search.call_args.kwargs["limit"])
        self.assertIn("message_key", client.search.call_args.kwargs["output_fields"])

    def test_emails_are_never_excluded_and_ask_for_no_more(self):
        hits = [{"id": "e1", "distance": 0.9, "entity": {"note_value": "email", "message_key": "a9"}}]
        results, client = self._search(hits, ["email_voyage_4_large"], exclude_message_ids={"a9"})
        self.assertEqual(["e1"], [r["id"] for r in results])
        self.assertEqual(2, client.search.call_args.kwargs["limit"])

    def test_this_conversation_searches_its_own_exchanges_only(self):
        results, client = self._search(
            [_hit("a2_0", "folded", 0.9, message_key="a2")],
            ["conversation_voyage_4_large", "email_voyage_4_large"],
            conversation_keys=["C1", "PARENT"],
        )
        self.assertEqual(1, client.search.call_count, "the email collection is not searched")
        self.assertEqual("conversation_voyage_4_large", client.search.call_args.kwargs["collection_name"])
        self.assertEqual(
            'customer_id == "CU1" and (conversation_key in ["C1", "PARENT"])',
            client.search.call_args.kwargs["filter"],
        )
        self.assertEqual(["a2_0"], [r["id"] for r in results])

    def test_an_empty_scope_finds_nothing(self):
        results, client = self._search([_hit("a2_0", "folded", 0.9)], ["conversation_voyage_4_large"], conversation_keys=[])
        self.assertEqual([], results)
        client.search.assert_not_called()


class NotesLeftInAVectorDbTests(unittest.TestCase):
    def _search(self, *collections):
        from graph.nodes import retrieval

        client = MagicMock()
        client.list_collections.return_value = list(collections)
        client.describe_collection.return_value = {"description": None}
        client.search.side_effect = lambda collection_name, **_: [[
            {"id": collection_name, "distance": 0.9, "entity": {"note_value": collection_name}},
        ]]
        with (
            patch.object(retrieval, "get_milvus_client", return_value=client),
            patch.object(retrieval, "customer_embedding_model", return_value=MagicMock()),
            patch.object(retrieval, "create_embeddings", return_value=[{"vector": [0.1, 0.2]}]) as embed,
            patch.object(retrieval, "visible_results", side_effect=lambda customer_id, results: results),
        ):
            results = asyncio.run(retrieval.search_knowledge("CU1", "trams", 5, 0.5, {}))
        return sorted(r["id"] for r in results), [c.kwargs["collection_name"] for c in client.search.call_args_list], embed

    def test_they_are_never_searched(self):
        found, searched, _ = self._search("notes_voyage_4_large", "conversation_voyage_4_large", "email_voyage_4_large")
        self.assertEqual(["conversation_voyage_4_large", "email_voyage_4_large"], found)
        self.assertNotIn("notes_voyage_4_large", searched)

    def test_notes_alone_are_an_empty_answer_that_costs_no_embedding(self):
        found, searched, embed = self._search("notes_voyage_4_large")
        self.assertEqual(([], []), (found, searched))
        embed.assert_not_called()

    def test_the_model_is_not_told_of_notes(self):
        from voice.graph_tool import KNOWLEDGE_TOOL

        for words in (SearchKnowledgeBaseTool.description, KNOWLEDGE_TOOL["description"]):
            self.assertNotRegex(words, r"(?i)\bnotes?\b")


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
