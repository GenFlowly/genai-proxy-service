"""
The streamed usage carries `by_model`: the part of the turn's tokens spent on
another model than the turn's, from the agent's own steps only (a helper's run
and a nested step are already counted in the step that ran them).

Run with `python -m unittest tests.test_streaming_usage_by_model`.
"""
import unittest

from langchain_core.messages import AIMessage

from streaming import stream_events_dicts

_XAI = {"xai/grok-4.3": {"input_tokens": 10, "output_tokens": 4, "total_tokens": 14}}


class _FakeGraph:
    def __init__(self, events):
        self._events = events

    async def astream_events(self, state, config=None, version=None):
        for event in self._events:
            yield event


def _model_end(node: str, tokens: int) -> dict:
    output = AIMessage(content="x")
    output.usage_metadata = {"input_tokens": tokens, "output_tokens": 0, "total_tokens": tokens}
    return {"event": "on_chat_model_end", "metadata": {"langgraph_node": node}, "data": {"output": output}}


def _node_end(node: str, usage: dict, namespace: str = "") -> dict:
    return {"event": "on_chain_end", "name": node,
            "metadata": {"langgraph_node": node, "langgraph_checkpoint_ns": namespace},
            "data": {"output": {"usage": usage}}}


class UsageByModelTests(unittest.IsolatedAsyncioTestCase):
    async def test_the_agents_steps_report_their_other_model_parts_once(self):
        events = [
            _model_end("subagent_generator", 14),
            # The helper's own node and a For each's nested step: counted by their parent step.
            _node_end("subagent_generator", {"total_tokens": 14, "by_model": _XAI}),
            _node_end("TOOLS", {"total_tokens": 14, "by_model": _XAI}, namespace="FE:1|TOOLS:2"),
            # The agent's Tools step, whose spawn_agent ran the helper.
            _node_end("TOOLS", {"total_tokens": 14, "by_model": _XAI}, namespace="TOOLS:3"),
            _model_end("AGENT", 20),
            _node_end("AGENT", {"total_tokens": 20}),
        ]
        payloads = []
        async for payload in stream_events_dicts(
            {"llm_provider": "openai", "customer_id": "cust-1"},
            graph=_FakeGraph(events),
            streaming_nodes={"AGENT"},
            builtin_tool_names={"spawn_agent"},
            node_type_map={"AGENT": "RESPONSE_GENERATOR", "TOOLS": "TOOL_EXECUTOR"},
        ):
            payloads.append(payload)

        usage = next(p["usage"] for p in payloads if "usage" in p)
        self.assertEqual(usage["total_tokens"], 34)
        self.assertEqual(usage["by_model"], _XAI)


if __name__ == "__main__":
    unittest.main()
