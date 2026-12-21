"""
A Human check pauses the run, the person replies, and a step after it reads
the reply's text through {human_response}. The apps resume with the typed
reply body from tests/fixtures/hitl (answer_human_input_reply.json).

Run with `python -m unittest tests.test_human_input`.
"""
import json
import os
import unittest
from unittest.mock import patch

from langchain_core.messages import AIMessage, HumanMessage
from langgraph.checkpoint.memory import MemorySaver
from langgraph.types import Command

import graph.nodes.llm_node as llm_node_module
from graph.dynamic_graph import _build_workflow

FIXTURES = os.path.join(os.path.dirname(os.path.abspath(__file__)), "fixtures", "hitl")


def _fixture(name: str):
    with open(os.path.join(FIXTURES, name)) as f:
        return json.load(f)


class HumanCheckReplyTest(unittest.IsolatedAsyncioTestCase):
    """Human check → LLM step ("The person said: {human_response}") → End."""

    async def _run(self, resume, human_config=None):
        seen: list = []

        class _Model:
            async def ainvoke(self, messages):
                seen.append(messages)
                reply = AIMessage(content="Lisbon is hilly.")
                reply.usage_metadata = {"input_tokens": 1, "output_tokens": 1, "total_tokens": 2}
                return reply

        def build(provider, creds, model, max_tokens, betas, tools_bound, tool_specs, *args, **kwargs):
            return _Model(), None

        human = {"prompt": "Which city should I describe?", **(human_config or {})}
        key = human.get("output_key", "human_response")
        agent = {"input_template": "The person said: {" + key + "}", "include_conversation_history": False}
        nodes = [{"nodeId": "ask", "nodeType": "HUMAN_INPUT", "config": json.dumps(human)},
                 {"nodeId": "agent", "nodeType": "GENERATION", "config": json.dumps(agent)}]
        record = {"graphId": "GR", "entryPoint": "ask", "maxIterations": 2,
                  "edges": json.dumps({"edges": [{"from": "ask", "to": "agent"}, {"from": "agent", "to": "__end__"}]})}
        workflow, limit = _build_workflow(record, nodes)
        app = workflow.compile(checkpointer=MemorySaver())
        cfg = {"configurable": {"thread_id": "run-hc"}, "recursion_limit": limit}
        state = {"customer_id": "cust-1", "client": "test", "data_type": "text", "request_source": "conversation",
                 "original_query": "Describe a city.", "llm_credentials": {}, "llm_provider": "openai",
                 "llm_model": "gpt-run", "conversation_history": [], "query_images": [], "query_files": [],
                 "tools": [], "query_tool_results": [], "builtin_tools": [], "loop_messages": [],
                 "trace": [], "scratch": {}, "usage": {}, "memory_enabled": False,
                 "node_configs": {"ask": human, "agent": agent}, "request_system_prompt": "persona"}
        with patch.object(llm_node_module, "_build_llm_and_structured", side_effect=build), \
                patch.object(llm_node_module, "credentials_for", return_value={}):
            await app.ainvoke(state, cfg)
            asked = [i.value for t in (await app.aget_state(cfg)).tasks for i in t.interrupts]
            out = await app.ainvoke(Command(resume=resume), cfg)
        prompts = [m.content for m in seen[-1] if isinstance(m, HumanMessage)]
        return asked, prompts, out

    async def test_the_next_step_reads_the_typed_reply_the_apps_send(self):
        answer = _fixture("answer_human_input_reply.json")
        asked, prompts, out = await self._run(answer)

        self.assertEqual([a["prompt"] for a in asked], ["Which city should I describe?"])
        self.assertEqual(prompts[-1], f"The person said: {answer['reply']}")
        self.assertEqual(out["scratch"]["human_response"], answer["reply"])

    async def test_the_activity_log_shows_the_reply_text(self):
        answer = _fixture("answer_human_input_reply.json")
        _, _, out = await self._run(answer)

        entry = next(e for e in out["trace"] if e.get("node") == "HUMAN_INPUT")
        self.assertEqual(entry["response"], answer["reply"])

    async def test_a_step_s_own_output_key_gets_the_text_too(self):
        _, prompts, out = await self._run({"reply": "Porto", "request_id": "ask"}, {"output_key": "city"})

        self.assertEqual(prompts[-1], "The person said: Porto")
        self.assertEqual(out["scratch"]["city"], "Porto")

    async def test_a_plain_string_reply_is_kept(self):
        _, prompts, _ = await self._run("Lisbon")

        self.assertEqual(prompts[-1], "The person said: Lisbon")

    async def test_any_other_object_is_kept_as_it_is(self):
        value = {"city": "Lisbon", "days": 2}
        _, prompts, out = await self._run(value)

        self.assertEqual(out["scratch"]["human_response"], value)
        self.assertEqual(prompts[-1], "The person said: " + json.dumps(value))


if __name__ == "__main__":
    unittest.main()
