"""
Unit tests for graph.knowledge_tool — the search_knowledge_base built-in.

Run with `python -m unittest tests.test_knowledge_tool`.

The tool is the bridge between the pipeline and agent shapes: the RETRIEVAL
node's search core exposed as a model-decided tool. Pinned here:

  * it searches with the CALLER's customer_id (tenant isolation comes from the
    context, never a model argument),
  * model-supplied knobs are clamped to sane bounds,
  * every failure path degrades to a message the model can act on — the tool
    never raises out of run().
"""
import unittest
from unittest.mock import AsyncMock, patch

import graph.nodes.tool_executor as tool_executor_module
from graph.knowledge_tool import SearchKnowledgeBaseTool
from graph_tools.base import GraphTool, Source, ToolContext, ToolResult


def _context() -> ToolContext:
    return ToolContext(customer_id="cust-1", store=None)


def _hit(title: str, note: str, score: float) -> dict:
    return {"id": "1", "distance": score, "entity": {"title": title, "note_value": note},
            "source_collection": "cust-1"}


class SearchKnowledgeBaseTests(unittest.IsolatedAsyncioTestCase):
    async def _run(self, args, results=None, error=None):
        search = AsyncMock(return_value=results or [])
        if error:
            search = AsyncMock(side_effect=error)
        # The tool imports search_knowledge lazily at call time, so patching
        # the retrieval module's attribute is sufficient.
        with patch("graph.nodes.retrieval.search_knowledge", search):
            out = await SearchKnowledgeBaseTool().run(args, _context())
        return out, search

    async def test_searches_with_the_contexts_customer_id(self):
        _, search = await self._run({"query": "refund policy"}, results=[_hit("Refunds", "30 days", 0.9)])

        kwargs = search.await_args.kwargs
        self.assertEqual(kwargs["customer_id"], "cust-1")
        self.assertEqual(kwargs["query"], "refund policy")

    async def test_each_hit_is_a_knowledge_source_the_host_numbers(self):
        out, _ = await self._run(
            {"query": "q"},
            results=[_hit("Refunds", "30 days for digital goods", 0.91),
                     _hit("Shipping", "ships in 2 days", 0.72)],
        )

        self.assertEqual([s.title for s in out.sources], ["Refunds", "Shipping"])
        self.assertEqual({s.origin for s in out.sources}, {"knowledge"})
        self.assertEqual({s.url for s in out.sources}, {""})
        # The model still reads each chunk and its score, under the host's [n] header.
        self.assertIn("similarity 0.91\n30 days for digital goods", out.sources[0].content)
        self.assertIn("similarity 0.72", out.sources[1].content)
        # The tool's own text never numbers results: the host owns numbering.
        self.assertIn("Knowledge base results for 'q' (2 match(es)", out.content)
        self.assertNotRegex(out.content, r"\[\d+\]")
        self.assertEqual(out.artifacts, [])

    async def test_a_note_hit_is_titled_by_the_note_and_refs_it(self):
        out, _ = await self._run({"query": "q"}, results=[{
            "id": "n1_0", "distance": 0.8, "source_collection": "notes_voyage_4_large",
            "entity": {"title": "Trip plan", "note_value": "Lisbon in May", "note_key": "note-1"},
        }])

        source = out.sources[0]
        self.assertEqual(source.title, "Trip plan")
        self.assertEqual(source.ref, {"type": "note", "key": "note-1"})
        self.assertTrue(source.content.startswith("Note · similarity 0.80"))

    async def test_a_conversation_hit_is_titled_by_its_conversation_and_refs_the_reply(self):
        out, _ = await self._run({"query": "q"}, results=[{
            "id": "m1_0", "distance": 0.88, "source_collection": "conversation_voyage_4_large",
            "conversation_title": "Packing for Lisbon",
            "entity": {"title": "", "note_value": "User: I prefer dark mode\nAssistant: noted",
                       "conversation_key": "conv-9", "message_key": "msg-4"},
        }])

        source = out.sources[0]
        self.assertEqual(source.title, "Packing for Lisbon")
        self.assertEqual(source.ref, {"type": "conversation", "key": "conv-9", "messageId": "msg-4"})
        self.assertIn("Past conversation · similarity 0.88", source.content)
        self.assertIn("I prefer dark mode", source.content)

    async def test_an_untitled_conversation_hit_keeps_an_empty_title(self):
        # The apps name it by its kind; the model reads the kind above the chunk.
        out, _ = await self._run({"query": "q"}, results=[{
            "id": "m1_0", "distance": 0.88, "source_collection": "conversation_voyage_4_large",
            "entity": {"note_value": "hi", "conversation_key": "conv-9"},
        }])

        self.assertEqual(out.sources[0].title, "")
        self.assertEqual(out.sources[0].ref, {"type": "conversation", "key": "conv-9"})
        self.assertTrue(out.sources[0].content.startswith("Past conversation"))

    async def test_an_email_hit_is_titled_by_its_subject_and_refs_the_message(self):
        out, _ = await self._run({"query": "q"}, results=[{
            "id": "cust-1:<abc@mail.example>", "distance": 0.7, "source_collection": "email_voyage_4_large",
            "entity": {"subject": "Invoice March"},
        }])

        source = out.sources[0]
        self.assertEqual(source.title, "Invoice March")
        self.assertEqual(source.ref, {"type": "email", "key": "<abc@mail.example>"})
        self.assertEqual(source.content, "Email · similarity 0.70")

    async def test_a_hit_without_its_key_has_no_ref(self):
        out, _ = await self._run({"query": "q"}, results=[{
            "id": "n1_0", "distance": 0.8, "source_collection": "notes_voyage_4_large",
            "entity": {"title": "Loose", "note_value": "x"},
        }])

        self.assertIsNone(out.sources[0].ref)

    async def test_empty_query_is_an_error_message_not_a_search(self):
        out, search = await self._run({"query": "   "})

        self.assertIn("query is empty", out.content)
        search.assert_not_awaited()

    async def test_clamps_top_k_and_min_score(self):
        _, search = await self._run({"query": "q", "top_k": 999, "min_score": 7})

        kwargs = search.await_args.kwargs
        self.assertEqual(kwargs["top_n"], 20)
        self.assertEqual(kwargs["similarity_threshold"], 1.0)

    async def test_non_numeric_knobs_fall_back_to_defaults(self):
        _, search = await self._run({"query": "q", "top_k": "lots", "min_score": "very"})

        kwargs = search.await_args.kwargs
        self.assertEqual(kwargs["top_n"], 5)
        self.assertEqual(kwargs["similarity_threshold"], 0.6)

    async def test_no_results_tells_the_model_how_to_retry(self):
        out, _ = await self._run({"query": "unicorns"}, results=[])

        self.assertIn("No knowledge base results", out.content)
        self.assertIn("min_score", out.content)

    async def test_search_failure_degrades_to_an_actionable_message(self):
        out, _ = await self._run({"query": "q"}, error=RuntimeError("zilliz down"))

        self.assertIn("Knowledge base search failed", out.content)
        self.assertNotIn("zilliz down", out.content)  # no infra detail leaks to the model

    async def test_no_vector_db_sends_the_user_to_settings(self):
        from encoding_library.utils.vector_db import VectorDBNotConfigured

        out, _ = await self._run({"query": "q"}, error=VectorDBNotConfigured("cust-1"))

        self.assertIn("until one is connected", out.content)

    async def test_no_platform_cluster_does_not_send_a_paygo_user_to_settings(self):
        from encoding_library.utils.vector_db import NoPlatformVectorDB

        out, _ = await self._run({"query": "q"}, error=NoPlatformVectorDB("cust-1"))

        self.assertIn("unavailable right now", out.content)
        self.assertNotIn("connected", out.content)


class _WebSearch(GraphTool):
    name = "web_search"
    description = "stub"
    parameters = {"type": "object", "properties": {}}

    async def run(self, args, context):
        return ToolResult(content="Web results:", sources=[
            Source(title="Page A", url="https://a.example"), Source(title="Page B", url="https://b.example"),
        ])


class NumberingWithOtherToolsTests(unittest.IsolatedAsyncioTestCase):
    """Knowledge hits join the turn's one numbered source list: the host
    numbers two knowledge searches and a web search 1..n in call order, with
    no gap and no clash, and each entry keeps what it is."""

    async def test_two_searches_and_a_web_search_number_one_to_n(self):
        hits = {
            "plan": [{"id": "n1_0", "distance": 0.9, "source_collection": "notes_voyage_4_large",
                      "entity": {"title": "Trip plan", "note_value": "May", "note_key": "note-1"}},
                     {"id": "n2_0", "distance": 0.8, "source_collection": "notes_voyage_4_large",
                      "entity": {"title": "Budget", "note_value": "2k", "note_key": "note-2"}}],
            "packing": [{"id": "m1_0", "distance": 0.85, "source_collection": "conversation_voyage_4_large",
                         "conversation_title": "Packing", "entity": {
                             "note_value": "umbrella", "conversation_key": "conv-9", "message_key": "msg-4"}}],
        }
        search = AsyncMock(side_effect=lambda **kw: hits[kw["query"]])
        state = {
            "customer_id": "cust-1",
            "builtin_tools": ["search_knowledge_base", "web_search"],
            "generated_response": "",
            "tool_calls": [
                {"id": "1", "name": "search_knowledge_base", "args": {"query": "plan"}},
                {"id": "2", "name": "web_search", "args": {"query": "lisbon"}},
                {"id": "3", "name": "search_knowledge_base", "args": {"query": "packing"}},
            ],
        }
        with patch("graph.nodes.retrieval.search_knowledge", search), \
                patch.object(tool_executor_module, "tools_for",
                             return_value=[SearchKnowledgeBaseTool(), _WebSearch()]), \
                patch.object(tool_executor_module, "resolve_tool_credentials_and_settings",
                             return_value=({}, {})):
            out = await tool_executor_module.tool_executor("node-1")(state)

        sources = out["tool_sources"]
        self.assertEqual([s["index"] for s in sources], [1, 2, 3, 4, 5])
        self.assertEqual([(s["title"], s["origin"]) for s in sources], [
            ("Trip plan", "knowledge"), ("Budget", "knowledge"),
            ("Page A", "web"), ("Page B", "web"), ("Packing", "knowledge"),
        ])
        self.assertEqual(sources[4]["ref"], {"type": "conversation", "key": "conv-9", "messageId": "msg-4"})
        messages = [m["content"] for m in out["loop_messages"][1:]]
        self.assertIn("[1] Trip plan\nNote · similarity 0.90\nMay", messages[0])
        self.assertIn("[2] Budget", messages[0])
        self.assertIn("[3] Page A (https://a.example)", messages[1])
        self.assertIn("[5] Packing\nPast conversation · similarity 0.85\numbrella", messages[2])


if __name__ == "__main__":
    unittest.main()
