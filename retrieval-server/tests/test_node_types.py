"""
The allowed graph node types are one list shared with the proxy, which
rejects any other type on write; the runtime refuses to build a graph that
holds one.

Run with `python -m unittest tests.test_node_types`.
"""
import json
import pathlib
import unittest
from unittest.mock import patch

from graph import node_types
from graph.dynamic_graph import _build_workflow

ROOT = pathlib.Path(__file__).resolve().parent.parent
PROXY_COPY = ROOT.parent / "genai-proxy-server" / "src" / "main" / "resources" / "config" / "graph-node-types.json"


def _graph(nodes: list[dict]) -> tuple[dict, list[dict]]:
    ids = [n["nodeId"] for n in nodes]
    edges = [{"from": a, "to": b} for a, b in zip(ids, ids[1:])] + [{"from": ids[-1], "to": "__end__"}]
    record = {"graphId": "GRtest", "entryPoint": ids[0], "edges": json.dumps({"edges": edges}), "maxIterations": 10}
    return record, nodes


class SharedListTest(unittest.TestCase):
    def test_matches_the_proxy_copy_byte_for_byte(self):
        self.assertTrue(PROXY_COPY.exists(), f"proxy list missing at {PROXY_COPY}")
        self.assertEqual(
            (ROOT / "engine" / "graph" / "node_types.json").read_bytes(),
            PROXY_COPY.read_bytes(),
            "retrieval-server/engine/graph/node_types.json must be a copy of the proxy's graph-node-types.json",
        )

    def test_allowed_types(self):
        self.assertEqual(
            node_types.NODE_KINDS,
            {
                "GENERATION": "llm",
                "QUERY_ANALYZER": "llm",
                "QUERY_REWRITER": "llm",
                "RESULT_RANKER": "llm",
                "RESPONSE_GENERATOR": "llm",
                "MEMORY": "memory",
                "TOOL_EXECUTOR": "tools",
                "HUMAN_INPUT": "human_input",
                "APPROVAL": "approval",
                "PARALLEL": "parallel",
                "FOR_EACH": "for_each",
                "LOOP": "loop",
                "ROUTE": "route",
                "CODING_AGENT": "coding",
            },
        )

    def test_removed_types_are_not_allowed(self):
        for removed in ("RETRIEVAL", "WEB_SEARCH", "RESPONSE_GENERATOR_WITH_REFLECTION"):
            self.assertNotIn(removed, node_types.NODE_KINDS)


class BuildTest(unittest.TestCase):
    def test_every_allowed_type_builds(self):
        nodes = [{"nodeId": f"N{i}", "nodeType": t} for i, t in enumerate(node_types.NODE_KINDS)]
        workflow, _ = _build_workflow(*_graph(nodes))
        self.assertEqual(set(workflow.nodes), {n["nodeId"] for n in nodes})

    def test_a_route_step_is_never_an_llm_step(self):
        nodes = [{"nodeId": "NODroute", "nodeType": "ROUTE"}]
        with patch("graph.dynamic_graph.make_llm_node", side_effect=AssertionError("built as an LLM step")):
            workflow, _ = _build_workflow(*_graph(nodes))
        self.assertEqual(workflow.nodes["NODroute"].runnable.afunc.__name__, "route_nodroute")

    def test_a_stored_node_of_a_removed_type_still_runs_as_an_llm_step(self):
        for old in ("RETRIEVAL", "WEB_SEARCH", "RESPONSE_GENERATOR_WITH_REFLECTION", "LLM", ""):
            with self.subTest(node_type=old):
                nodes = [{"nodeId": "NODmem", "nodeType": "MEMORY"}, {"nodeId": "NODold", "nodeType": old}]
                with self.assertLogs("graph.node_types", level="WARNING") as logs:
                    workflow, _ = _build_workflow(*_graph(nodes))
                self.assertEqual(set(workflow.nodes), {"NODmem", "NODold"})
                self.assertEqual(node_types.node_kind(old, "NODold"), node_types.LLM)
                self.assertIn("running it as an LLM step", logs.output[0])


if __name__ == "__main__":
    unittest.main()


class DefaultOutputKeyTest(unittest.TestCase):
    """What a step writes when its config names nothing, read from the shared file."""

    def test_a_generation_step_without_an_output_name_gives_the_answer(self):
        self.assertEqual(node_types.DEFAULT_OUTPUT_KEYS,
                         {"GENERATION": "generated_response", "CODING_AGENT": "coding_result"})
        self.assertEqual(node_types.default_output_key("GENERATION", {"input_template": "{original_query}"}),
                         "generated_response")
        self.assertEqual(node_types.default_output_key("GENERATION", {"output_key": "  "}), "generated_response")

    def test_a_name_or_output_fields_win_and_other_types_have_no_default(self):
        self.assertIsNone(node_types.default_output_key("GENERATION", {"output_key": "draft"}))
        self.assertIsNone(node_types.default_output_key(
            "GENERATION", {"output": [{"key": "a", "label": "A", "type": "text"}]}))
        self.assertIsNone(node_types.default_output_key("QUERY_ANALYZER", {}))

