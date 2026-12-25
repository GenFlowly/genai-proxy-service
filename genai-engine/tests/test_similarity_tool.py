"""
similarity tool: clusters by embedding similarity, limits, errors the model
can read, and the customer's embedding model. The embedding call is stubbed
with vectors whose cosine similarities are known.

Run with `python -m unittest tests.test_similarity_tool`.
"""
import json
import math
import unittest
from unittest.mock import patch

from langchain_core.messages import AIMessage, ToolMessage

import graph.nodes.llm_node as llm_node_module
from graph import similarity_tool
from graph.dynamic_graph import _build_workflow
from graph.similarity_tool import SimilarityTool
from graph_tools.base import ToolContext
from graph_tools.storage import ArtifactStore

# Cosine similarities: the two height claims 0.97; the two date claims 0.92;
# height vs date 0 or ~0.1.
VECTORS = {
    "The Eiffel Tower is 330 m tall": [1.0, 0.0, 0.0],
    "Its height is 330 metres": [0.97, math.sqrt(1 - 0.97 ** 2), 0.0],
    "It was completed in 1889": [0.0, 0.0, 1.0],
    "It opened in 1889": [0.0, math.sqrt(1 - 0.92 ** 2), 0.92],
    "Gustave Eiffel's company built it": [0.0, -1.0, 0.0],
}
CLAIMS = [{"id": f"c{i}", "text": t} for i, t in enumerate(VECTORS, start=1)]


class _NoStore(ArtifactStore):
    def put(self, key, data, media_type):
        raise AssertionError("similarity saves no files")


def _context(threshold=None):
    return ToolContext(customer_id="cust-1", store=_NoStore(), runtime={"similarity_threshold": threshold})


def _fake_embeddings(texts, encoder, customer_id=None):
    return [{"text": t, "vector": VECTORS[t], "index": i} for i, t in enumerate(texts)]


class _Embedding:
    def __init__(self, missing_key=False):
        self.missing_key, self.calls = missing_key, 0

    def __enter__(self):
        from encoding_library.utils.embedding_utils import EmbeddingKeyMissing

        def encoder(customer_id, model_type, model_name):
            if self.missing_key:
                raise EmbeddingKeyMissing(model_type)
            return object()

        def embed(texts, enc, customer_id=None):
            self.calls += 1
            return _fake_embeddings(texts, enc, customer_id)

        self._patches = [
            patch.object(similarity_tool, "embedding_model_of", return_value=("voyage", "voyage-4-large")),
            patch("graph.nodes.retrieval.customer_embedding_model", side_effect=encoder),
            patch("encoding_library.utils.embedding_utils.create_embeddings", side_effect=embed),
        ]
        for p in self._patches:
            p.start()
        return self

    def __exit__(self, *exc):
        for p in self._patches:
            p.stop()


async def _run(args, missing_key=False, threshold=None):
    with _Embedding(missing_key) as embedding:
        result = await SimilarityTool().run(args, _context(threshold))
    return result, embedding.calls


def _clusters(result):
    return [sorted(c["ids"]) for c in json.loads(result.content)["clusters"]]


class SimilarityToolTest(unittest.IsolatedAsyncioTestCase):
    async def test_paraphrases_share_a_cluster_and_unrelated_claims_stand_alone(self):
        result, _ = await _run({"texts": CLAIMS})

        self.assertEqual(sorted(_clusters(result)), [["c1", "c2"], ["c3", "c4"], ["c5"]])
        body = json.loads(result.content)
        height = next(c for c in body["clusters"] if "c1" in c["ids"])
        self.assertEqual(height["pairs"], [{"a": "c1", "b": "c2", "score": 0.97}])
        self.assertEqual((body["threshold"], body["model"]), (0.85, "voyage-4-large"))

    async def test_raising_the_steps_threshold_splits_a_borderline_cluster(self):
        result, _ = await _run({"texts": CLAIMS}, threshold=0.95)

        self.assertEqual(sorted(_clusters(result)), [["c1", "c2"], ["c3"], ["c4"], ["c5"]])
        self.assertEqual(json.loads(result.content)["threshold"], 0.95)

    async def test_the_model_cant_change_the_threshold(self):
        self.assertNotIn("threshold", SimilarityTool.parameters["properties"])
        result, _ = await _run({"texts": CLAIMS, "threshold": 0.95})

        self.assertEqual(sorted(_clusters(result)), [["c1", "c2"], ["c3", "c4"], ["c5"]])

    def test_a_threshold_out_of_range_or_unreadable_is_clamped_or_the_default(self):
        self.assertEqual(
            [similarity_tool.threshold_of(v) for v in (None, "x", 0.9, "0.7", 1.5, -1)],
            [0.85, 0.85, 0.9, 0.7, 1.0, 0.0])

    async def test_501_texts_return_the_limit_error_without_embedding(self):
        texts = [{"id": str(i), "text": "x"} for i in range(501)]
        result, calls = await _run({"texts": texts})

        self.assertIn("at most 500 texts per call (got 501)", result.content)
        self.assertEqual(calls, 0)

    async def test_bad_input_reads_as_an_error_the_model_can_fix(self):
        for args, message in [
            ({"texts": []}, "texts is empty"),
            ({"texts": [{"id": "a", "text": " "}]}, "texts[0] needs an id and a non-empty text"),
            ({"texts": [{"id": "a", "text": "x"}, {"id": "a", "text": "y"}]}, "every text needs its own id"),
        ]:
            result, calls = await _run(args)
            self.assertIn(message, result.content)
            self.assertEqual(calls, 0)

    async def test_no_embedding_key_returns_a_readable_error(self):
        result, _ = await _run({"texts": CLAIMS}, missing_key=True)

        self.assertEqual(result.content, similarity_tool.NO_KEY_MESSAGE)
        self.assertIn("No embedding key on this account", result.content)


class RefusedKeyTest(unittest.IsolatedAsyncioTestCase):
    async def test_a_refused_key_reads_as_such(self):
        class AuthenticationError(Exception):
            pass

        with patch.object(similarity_tool, "embedding_model_of", return_value=("voyage", "voyage-4-large")), \
                patch("graph.nodes.retrieval.customer_embedding_model", return_value=object()), \
                patch("encoding_library.utils.embedding_utils.create_embeddings",
                      side_effect=AuthenticationError("Provided API key is invalid.")):
            result = await SimilarityTool().run({"texts": CLAIMS}, _context())

        self.assertEqual(result.content, similarity_tool.KEY_REFUSED_MESSAGE)


class EmbeddingModelTest(unittest.TestCase):
    def _model(self, item):
        class _Table:
            def get_item(self, **kwargs):
                return {"Item": item} if item is not None else {}

        class _DDB:
            def Table(self, name):
                assert name == "CustomerPreferences"
                return _Table()

        with patch("graph.credentials._shared_clients", return_value=(_DDB(), None)):
            return similarity_tool.embedding_model_of("cust-1")

    def test_the_customers_one_embedding_model(self):
        self.assertEqual(self._model({"embeddingModel": "text-embedding-3-small"}), ("openai", "text-embedding-3-small"))
        self.assertEqual(self._model({"embeddingModel": "voyage-3.5"}), ("voyage", "voyage-3.5"))
        self.assertEqual(self._model({"embeddingModelConversations": "voyage-3-lite"}), ("voyage", "voyage-3-lite"))

    def test_the_model_the_proxy_shows_wins_when_the_fields_differ(self):
        both = {"embeddingModel": "text-embedding-3-small", "embeddingModelConversations": "voyage-3-lite"}
        self.assertEqual(self._model(both), ("voyage", "voyage-3-lite"))
        self.assertEqual(self._model({"embeddingModelNotes": "voyage-3.5"}), ("voyage", "voyage-3.5"))

    def test_the_platform_default_model_before_one_is_chosen(self):
        self.assertEqual(self._model(None), ("voyage", "voyage-4-large"))
        self.assertEqual(self._model({"embeddingModel": " "}), ("voyage", "voyage-4-large"))


class _Aligner:
    """An LLM step that calls similarity once, then answers with what it read."""

    def __init__(self):
        self.tool_results = []

    def build(self, provider, creds, model, max_tokens, betas, tools_bound, tool_specs, *args, **kwargs):
        aligner = self

        class _LLM:
            async def ainvoke(self, messages):
                results = [m for m in messages if isinstance(m, ToolMessage)]
                if results:
                    aligner.tool_results.append(str(results[-1].content))
                    msg = AIMessage(content="Grouped them myself.")
                else:
                    msg = AIMessage(content="Grouping.", tool_calls=[
                        {"id": "sim-1", "name": "similarity", "args": {"texts": CLAIMS}}])
                msg.usage_metadata = {"input_tokens": 2, "output_tokens": 1, "total_tokens": 3}
                return msg

        return _LLM(), None


_ALIGN = {"output_key": "agreement", "input_template": "{original_query}", "tools": ["similarity"],
          "include_conversation_history": False}


class AlignStepTest(unittest.IsolatedAsyncioTestCase):
    async def _align(self, configs, missing_key=False):
        nodes = [{"nodeId": "Align", "nodeType": "QUERY_ANALYZER"}, {"nodeId": "T", "nodeType": "TOOL_EXECUTOR"}]
        record = {"graphId": "GR", "entryPoint": "Align", "maxIterations": 3, "edges": json.dumps({
            "edges": [{"from": "T", "to": "Align"}],
            "conditional_edges": [{"from": "Align", "condition_type": "tool_route",
                                   "routes": {"builtin": "T", "caller": "__end__", "none": "__end__"}}]})}
        workflow, limit = _build_workflow(record, nodes)
        state = {"customer_id": "cust-1", "client": "test", "data_type": "text", "request_source": "conversation",
                 "original_query": "q", "llm_credentials": {}, "llm_provider": "openai", "llm_model": "m",
                 "conversation_history": [], "query_images": [], "query_files": [], "tools": [],
                 "query_tool_results": [], "builtin_tools": ["similarity"], "loop_messages": [], "trace": [],
                 "scratch": {}, "usage": {}, "memory_enabled": False, "node_configs": configs}
        aligner = _Aligner()
        with _Embedding(missing_key), \
                patch.object(llm_node_module, "_build_llm_and_structured", side_effect=aligner.build), \
                patch.object(llm_node_module, "credentials_for", return_value={}):
            result = await workflow.compile().ainvoke(state, config={"recursion_limit": limit})
        return result, aligner.tool_results

    async def test_without_an_embedding_key_the_step_still_finishes(self):
        result, tool_results = await self._align({"Align": _ALIGN, "T": {"tools": []}}, missing_key=True)

        self.assertEqual(result["scratch"]["agreement"], "Grouped them myself.")
        self.assertEqual(len(tool_results), 1)
        self.assertIn("No embedding key on this account", tool_results[0])

    async def test_the_step_sets_the_threshold(self):
        _, tool_results = await self._align({"Align": {**_ALIGN, "similarityThreshold": 0.95}, "T": {"tools": []}})

        body = json.loads(tool_results[0])
        self.assertEqual(body["threshold"], 0.95)
        self.assertEqual(sorted(sorted(c["ids"]) for c in body["clusters"]), [["c1", "c2"], ["c3"], ["c4"], ["c5"]])

    async def test_the_answering_step_reads_it_from_its_tools_step(self):
        answering = {k: v for k, v in _ALIGN.items() if k != "tools"} | {"output_key": "generated_response"}
        _, tool_results = await self._align(
            {"Align": answering, "T": {"tools": ["similarity"], "similarity_threshold": 0.95}})

        self.assertEqual(json.loads(tool_results[0])["threshold"], 0.95)

    async def test_without_one_the_default(self):
        _, tool_results = await self._align({"Align": _ALIGN, "T": {"tools": []}})

        self.assertEqual(json.loads(tool_results[0])["threshold"], 0.85)


if __name__ == "__main__":
    unittest.main()
