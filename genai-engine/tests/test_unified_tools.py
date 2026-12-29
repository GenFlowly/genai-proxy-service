"""search_knowledge_base from the unified index, and beside it."""
import logging
import threading
import unittest
from unittest.mock import MagicMock, patch

from encoding_library.core import RagConfig
from graph.knowledge_tool import SearchKnowledgeBaseTool
from graph.nodes import retrieval
from graph_tools.base import ToolContext
from tests.unified_index import Counted, FailingText, Index, at

ME, THEM = "CU1", "CU2"


def _context(customer=ME, **runtime) -> ToolContext:
    context = ToolContext(customer_id=customer, store=None)
    context.runtime.update(runtime)
    return context


def _titles(result) -> list[str]:
    return [source.title for source in result.sources]


class KnowledgeToolTest(Counted):
    def setUp(self):
        super().setUp()
        self.index = Index()
        self.index.add(ME, "conversation", "a1", "the tram to Belem", cosine=0.9, parent="C1", title="Lisbon")
        self.index.add(ME, "conversation", "a2", "tram tickets and passes", cosine=0.65, parent="C2", title="Tickets")
        self.index.add(ME, "conversation", "a3", "a weak match", cosine=0.5, parent="C2", title="Tickets")
        self.index.add(THEM, "conversation", "b1", "the tram to Belem of another", cosine=1.0, parent="C9", title="Theirs")
        self.index.add(ME, "memory", "MEM#1", "takes the tram to Belem", cosine=1.0)
        self.index.add(ME, "instruction", "INS-1", "the tram to Belem persona", cosine=1.0)
        self.index.key_for(ME)

    async def run_tool(self, query="tram Belem", runtime=None, customer=ME, answers="tool", **args):
        self.index.installed(self, answers=answers)
        with patch.object(retrieval, "get_milvus_client", side_effect=AssertionError("today's search was asked")):
            return await SearchKnowledgeBaseTool().run({"query": query, **args}, _context(customer, **(runtime or {})))

    async def test_it_finds_the_customers_past_exchanges_only(self):
        result = await self.run_tool()
        self.assertEqual(_titles(result), ["Lisbon", "Tickets"])
        self.assertEqual(result.sources[0].ref, {"type": "conversation", "key": "C1", "messageId": "a1"})
        self.assertEqual(result.sources[0].content, "Past conversation · similarity 0.90\nthe tram to Belem")
        self.assertIn("best match first", result.content)

    async def test_another_customer_gets_nothing_of_theirs(self):
        self.index.key_for("CU3")
        self.assertIn("No knowledge base results", (await self.run_tool(customer="CU3")).content)

    async def test_the_models_min_score_goes_before_the_deployments_floor(self):
        self.index.rag.config = RagConfig(floors={"tool": 0.8})
        self.assertEqual(_titles(await self.run_tool()), ["Lisbon"])
        self.assertEqual(_titles(await self.run_tool(min_score=0.4)), ["Lisbon", "Tickets", "Tickets"])

    async def test_words_alone_must_hold_two_of_the_question(self):
        self.index.targets.clear()
        result = await self.run_tool("tram Belem ferry")
        self.assertEqual([source.content for source in result.sources], ["Past conversation · matches the words\nthe tram to Belem"])

    async def test_exchanges_in_the_prompt_never_come_back_and_are_made_up_for(self):
        result = await self.run_tool(top_k=1, runtime={"context_window": {"conversation_id": "C1", "exclude_message_ids": ["a1"]}})
        self.assertEqual([source.ref["messageId"] for source in result.sources], ["a2"])

    async def test_this_conversation_is_its_lineage_alone(self):
        with patch("graph.visibility.conversation_lineage", return_value=["C2"]):
            result = await self.run_tool(scope="this_conversation", runtime={"context_window": {"conversation_id": "C2"}})
        self.assertEqual([source.ref["key"] for source in result.sources], ["C2"])
        with patch("graph.visibility.conversation_lineage", return_value=["C9"]):
            result = await self.run_tool(scope="this_conversation", runtime={"context_window": {"conversation_id": "C9"}})
        self.assertEqual(result.sources, [])

    async def test_a_forks_copy_comes_once(self):
        self.index.add(ME, "conversation", "f1", "the tram to Belem", cosine=0.9, parent="C3", title="Lisbon, forked")
        self.assertEqual(len(_titles(await self.run_tool())), 2)

    async def test_a_failure_is_said_and_logged_without_the_question(self):
        self.index = Index(text=FailingText())
        with self.assertLogs("graph.knowledge_tool", logging.ERROR) as logs:
            result = await self.run_tool("a quiet wish")
        self.assertIn("search failed", result.content)
        self.assertNotIn("quiet", "".join(logs.output))
        self.assertNotIn("text index is away", "".join(logs.output))

    async def test_a_search_out_of_time_is_said(self):
        release = threading.Event()
        self.addCleanup(release.set)
        with patch.object(self.index.text, "search", lambda *_, **__: release.wait(5)), \
                patch.object(retrieval, "_SEARCH_SECONDS", 0.1):
            self.assertIn("search failed", (await self.run_tool()).content)

    async def test_the_searches_are_counted_as_before(self):
        seen = []
        with patch("encoding_library.observability.decorators.count", lambda name, *a, **labels: seen.append(name)):
            await self.run_tool()
        self.assertIn("vector_retrieval_total", seen)

    async def test_beside_todays_answer(self):
        self.index.installed(self, compares="tool")
        client = MagicMock()
        client.search.return_value = [[
            {"id": f"{key}_0", "distance": score, "entity": {"note_value": key, "conversation_key": parent, "message_key": key}}
            for key, parent, score in (("a1", "C1", 0.9), ("a3", "C2", 0.5), ("a7", "C7", 0.8))]]
        with patch.object(retrieval, "get_milvus_client", return_value=client), \
                patch.object(retrieval, "_discover_collections",
                             return_value={("voyage", "voyage-4-large"): ["conversation_voyage_4_large"]}), \
                patch.object(retrieval, "customer_embedding_model"), \
                patch.object(retrieval, "create_embeddings", return_value=[{"vector": at(1.0)}]), \
                patch.object(retrieval, "visible_results", side_effect=lambda customer_id, results: results):
            result = await SearchKnowledgeBaseTool().run({"query": "tram Belem"}, _context())
        self.assertEqual([source.ref["messageId"] for source in result.sources], ["a1", "a7"])
        self.assertIn("highest similarity first", result.content)
        self.assertEqual(self.compared(), {"kept": 1, "lost": 1, "added": 1})
        self.assertEqual(self.index.vendor.asked, [])


if __name__ == "__main__":
    unittest.main()
