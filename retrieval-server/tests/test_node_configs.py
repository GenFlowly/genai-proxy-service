"""
Node configs as every run path builds them (routes.retrieve._build_node_configs):
a GENERATION step without an output name gives the run's answer, as the
proxy's data flow and the editor assume. A chat run of such a step used to
save its reply under no name and answer with nothing.

Run with `python -m unittest tests.test_node_configs`.
"""
import json
import unittest
from unittest.mock import patch

from langchain_core.messages import AIMessage

import graph.nodes.llm_node as llm_node_module
from graph.dynamic_graph import _build_workflow
from routes.retrieve import _build_node_configs


def _node(node_id, node_type, config):
    return {"nodeId": node_id, "nodeType": node_type, "config": json.dumps(config)}


class NodeConfigsTest(unittest.TestCase):
    def test_a_generation_step_without_an_output_name_gives_the_answer(self):
        _, configs, _ = _build_node_configs([_node("W", "GENERATION", {"input_template": "{original_query}"})])
        self.assertEqual(configs["W"]["output_key"], "generated_response")
        self.assertNotIn("include_conversation_history", configs["W"])  # chat history stays on by default

    def test_a_named_step_one_with_output_fields_and_other_types_keep_their_own(self):
        fields = [{"key": "answer", "label": "Answer", "type": "text"}]
        _, configs, _ = _build_node_configs([
            _node("Named", "GENERATION", {"output_key": "draft"}),
            _node("Fields", "GENERATION", {"output": fields}),
            _node("Judge", "QUERY_ANALYZER", {"system_prompt": "Judge."}),
        ])
        self.assertEqual(configs["Named"]["output_key"], "draft")
        self.assertNotIn("output_key", configs["Fields"])
        self.assertNotIn("output_key", configs["Judge"])


    def test_the_default_comes_from_the_file_shared_with_the_proxy(self):
        from graph import node_types
        with patch.dict(node_types.DEFAULT_OUTPUT_KEYS, {"GENERATION": "draft"}, clear=True):
            _, configs, _ = _build_node_configs([_node("W", "GENERATION", {})])
        self.assertEqual(configs["W"]["output_key"], "draft")


class ChatRunAnswersTest(unittest.IsolatedAsyncioTestCase):
    async def test_a_chat_run_of_a_step_without_an_output_name_answers(self):
        nodes = [_node("W", "GENERATION", {"input_template": "{original_query}"})]
        record = {"graphId": "GR", "entryPoint": "W", "maxIterations": 4,
                  "edges": json.dumps({"edges": [{"from": "W", "to": "__end__"}]})}
        workflow, limit = _build_workflow(record, nodes)
        _, configs, _ = _build_node_configs(nodes)

        class _LLM:
            async def ainvoke(self, messages):
                msg = AIMessage(content="A mutex lets one thread in at a time.")
                msg.usage_metadata = {"input_tokens": 2, "output_tokens": 1, "total_tokens": 3}
                return msg

        state = {"customer_id": "cust-1", "client": "test", "data_type": "text", "request_source": "conversation",
                 "original_query": "What is a mutex?", "llm_credentials": {}, "llm_provider": "openai",
                 "llm_model": "gpt-run", "conversation_history": [], "query_images": [], "query_files": [],
                 "tools": [], "query_tool_results": [], "builtin_tools": [], "loop_messages": [], "trace": [],
                 "scratch": {}, "usage": {}, "memory_enabled": False, "node_configs": configs,
                 "request_system_prompt": "persona", "entitlements": {}}
        with patch.object(llm_node_module, "_build_llm_and_structured", return_value=(_LLM(), None)), \
                patch.object(llm_node_module, "credentials_for", return_value={}):
            result = await workflow.compile().ainvoke(state, config={"recursion_limit": limit})
        self.assertEqual(result["generated_response"], "A mutex lets one thread in at a time.")
        self.assertNotIn(None, result["scratch"])


if __name__ == "__main__":
    unittest.main()
