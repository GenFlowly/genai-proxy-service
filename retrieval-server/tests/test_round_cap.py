"""
Round awareness and the graceful round cap: a real compiled agent graph
(Agent ⇄ Tools, optionally behind Memory) and a real subagent loop, with only
the vendor call stubbed.

Run with `python -m unittest tests.test_round_cap`.

A round is one call of a step that runs the in-graph tool loop. The graph's
maxIterations is the max rounds; every round ends with a line saying where
the loop stands (after the tool exchange, so the system prompt stays the same
and the prompt caches keep hitting), the last two rounds before the cap say to wrap up, and the last
round binds no tools, so the cap ends the turn with an answer.
"""
import json
import unittest
from unittest.mock import patch

from langchain_core.messages import AIMessage, HumanMessage, SystemMessage

import graph.nodes.llm_node as llm_node_module
from activity.recorder import ActivityRecorder, model_call
from graph.dynamic_graph import _build_workflow, recursion_limit_for
from graph.nodes.llm_node import is_round_line, round_line, round_message
from graph.subagent import run_subagent

_AGENT = "NODagent"
_TOOLS = "NODtools"
_MEMORY = "NODmemory"


class _ScriptedLLM:
    """Asks for a write_todos call whenever tools are bound, unless told to
    answer from a given call on; records each call's system prompt, its last
    message and whether tools were bound."""

    def __init__(self, answer_from_call=None):
        self.answer_from_call = answer_from_call
        self.calls = []  # (round line: the last message, tools_bound, system_prompt)

    def build(self, provider, creds, model, max_tokens, betas, tools_bound, tool_specs, *args, **kwargs):
        llm = self

        class _Bound:
            async def ainvoke(self, messages):
                llm.calls.append((str(messages[-1].content), tools_bound, str(messages[0].content)))
                n = len(llm.calls)
                if tools_bound and (llm.answer_from_call is None or n < llm.answer_from_call):
                    message = AIMessage(content="Let me note that down.", tool_calls=[{
                        "id": f"call_{n}", "name": "write_todos",
                        "args": {"todos": [{"content": f"step {n}", "status": "pending"}]},
                    }])
                else:
                    message = AIMessage(content=f"Final answer after {n} calls.")
                message.usage_metadata = {"input_tokens": 10, "output_tokens": 2, "total_tokens": 12}
                return message

        return _Bound(), None


def _graph(max_iterations: int, with_memory: bool = False, step_rounds: int | None = None):
    nodes = [
        {"nodeId": _AGENT, "nodeType": "RESPONSE_GENERATOR"},
        {"nodeId": _TOOLS, "nodeType": "TOOL_EXECUTOR"},
    ]
    if step_rounds is not None:
        nodes[0]["config"] = json.dumps({"max_rounds": step_rounds})
    edges = [{"from": _TOOLS, "to": _AGENT}]
    entry = _AGENT
    if with_memory:
        nodes.insert(0, {"nodeId": _MEMORY, "nodeType": "MEMORY"})
        edges.append({"from": _MEMORY, "to": _AGENT})
        entry = _MEMORY
    record = {
        "graphId": "GRtest",
        "entryPoint": entry,
        "maxIterations": max_iterations,
        "edges": json.dumps({
            "edges": edges,
            "conditional_edges": [{
                "from": _AGENT, "condition_type": "tool_route",
                "routes": {"builtin": _TOOLS, "caller": "__end__", "none": "__end__"},
            }],
        }),
    }
    workflow, recursion_limit = _build_workflow(record, nodes)
    return workflow.compile(), recursion_limit, {n["nodeId"]: n["nodeType"] for n in nodes}


def _state(step_rounds: int | None = None) -> dict:
    state = {
        "customer_id": "cust-1",
        "client": "test",
        "data_type": "text",
        "request_source": "conversation",
        "original_query": "plan a trip",
        "llm_credentials": {},
        "llm_provider": "openai",
        "llm_model": "gpt-test",
        "conversation_history": [],
        "query_images": [],
        "query_files": [],
        "tools": [],
        "query_tool_results": [],
        "builtin_tools": ["write_todos"],
        "loop_messages": [],
        "trace": [],
        "scratch": {},
        "usage": {},
        "memory_enabled": False,
        "node_configs": {
            _AGENT: {"output_key": "generated_response", "input_template": "{original_query}",
                     "response_format": "text", "include_conversation_history": False},
            _TOOLS: {"tools": ["write_todos"]},
        },
        "request_system_prompt": "You are a helpful assistant.",
    }
    if step_rounds is not None:
        state["node_configs"][_AGENT]["max_rounds"] = step_rounds
    return state


async def _run(max_iterations: int, answer_from_call=None, with_memory=False, record_activity=False,
               step_rounds=None):
    llm = _ScriptedLLM(answer_from_call)
    graph, recursion_limit, node_types = _graph(max_iterations, with_memory, step_rounds)
    recorder = ActivityRecorder(node_type_map=node_types, node_name_map={}, streaming_nodes=set()) if record_activity else None
    activity = []
    with patch.object(llm_node_module, "_build_llm_and_structured", side_effect=llm.build), \
            patch.object(llm_node_module, "credentials_for", return_value={}):
        if recorder is None:
            result = await graph.ainvoke(_state(step_rounds), config={"recursion_limit": recursion_limit})
        else:
            result = None
            async for event in graph.astream_events(_state(step_rounds), config={"recursion_limit": recursion_limit}, version="v2"):
                activity.extend(recorder.observe(event))
                if event.get("event") == "on_chain_end" and not event.get("metadata", {}).get("langgraph_node"):
                    result = (event.get("data") or {}).get("output")
    return llm, result, activity


class RoundLineTest(unittest.TestCase):
    def test_lines_for_max_eight(self):
        self.assertEqual(round_line(1, 8), "This is round 1 of 8.")
        self.assertEqual(round_line(5, 8), "This is round 5 of 8.")
        self.assertEqual(
            round_line(6, 8),
            "This is round 6 of 8. Start wrapping up: you can call tools in this round "
            "and 1 more; after that you must answer with what you have.",
        )
        self.assertEqual(
            round_line(7, 8),
            "This is round 7 of 8. Start wrapping up: this is the last round in which "
            "you can call tools; next round you must answer with what you have.",
        )
        self.assertEqual(
            round_line(8, 8),
            "This is round 8 of 8. It is the last round, so tools are off: give your best "
            "final answer now from what you already have, and say plainly what you could "
            "not verify.",
        )

    def test_openai_gets_it_as_a_system_message_every_round(self):
        for round_no in range(1, 9):
            message = round_message("openai", round_no, 8)
            self.assertIsInstance(message, SystemMessage)
            self.assertEqual(message.content, round_line(round_no, 8))

    def test_other_vendors_hear_nothing_until_it_is_time_to_wrap_up(self):
        for provider in ("anthropic", "gemini", "xai", "mistral"):
            self.assertEqual([round_message(provider, n, 8) for n in range(1, 6)], [None] * 5)

    def test_other_vendors_get_a_user_message_that_says_it_is_not_the_persons(self):
        for provider in ("anthropic", "gemini", "xai", "mistral"):
            for round_no in (6, 7, 8):
                message = round_message(provider, round_no, 8)
                self.assertIsInstance(message, HumanMessage)
                self.assertIn("not from the person", message.content)
                self.assertTrue(message.content.endswith(round_line(round_no, 8)))
                self.assertTrue(is_round_line(message.content))

    def test_a_short_cap_warns_other_vendors_from_the_first_round(self):
        self.assertIn("Start wrapping up", round_message("anthropic", 1, 3).content)
        self.assertIn("It is the last round", round_message("anthropic", 1, 1).content)

    def test_the_activity_log_keeps_the_prompt_and_system_prompt_apart_from_it(self):
        for provider in ("openai", "anthropic"):
            call = model_call([SystemMessage(content="Be brief."), HumanMessage(content="Translate this for me."),
                               round_message(provider, 7, 8)])
            self.assertEqual(call["system"], "Be brief.")
            self.assertEqual(call["prompt"], "Translate this for me.")

    def test_a_cap_of_one_is_the_last_round_at_once(self):
        self.assertIn("It is the last round, so tools are off", round_line(1, 1))

    def test_recursion_limit_covers_every_round_of_every_step(self):
        # Each step can take max rounds, two supersteps each, plus one pass.
        for rounds, nodes in ((8, 2), (40, 3), (1, 1), (100, 10)):
            self.assertGreater(recursion_limit_for(rounds, nodes), nodes * (2 * rounds) + nodes)


class GracefulCapTest(unittest.IsolatedAsyncioTestCase):
    async def test_max_eight_with_a_model_that_always_asks_for_tools(self):
        llm, result, _ = await _run(8)

        self.assertEqual(len(llm.calls), 8)
        self.assertEqual([bound for _, bound, _ in llm.calls], [True] * 7 + [False])
        self.assertEqual(result["generated_response"], "Final answer after 8 calls.")
        self.assertFalse(result.get("tool_calls"))
        self.assertIsNone(result.get("error"))
        self.assertEqual(result["rounds"], {_AGENT: 8})

    async def test_prompt_text_per_round(self):
        llm, _, _ = await _run(8)
        prompts = [p for p, _, _ in llm.calls]

        self.assertIn("This is round 1 of 8.", prompts[0])
        self.assertNotIn("wrapping up", prompts[0])
        for i in range(5):
            self.assertNotIn("wrapping up", prompts[i])
        self.assertIn("This is round 6 of 8. Start wrapping up", prompts[5])
        self.assertIn("This is round 7 of 8. Start wrapping up", prompts[6])
        self.assertIn("This is round 8 of 8. It is the last round, so tools are off", prompts[7])

    async def test_the_system_prompt_is_the_same_in_every_round_that_binds_tools(self):
        llm, _, _ = await _run(8)
        systems = [system for _, bound, system in llm.calls if bound]

        self.assertEqual(len(systems), 7)
        self.assertEqual(len(set(systems)), 1)
        self.assertNotIn("This is round", systems[0])

    async def test_the_last_round_carries_no_tool_instructions(self):
        llm, _, _ = await _run(3)
        prompts = [system for _, _, system in llm.calls]

        preamble = "Whenever you decide to call one or more tools"
        self.assertIn(preamble, prompts[0])
        self.assertIn(preamble, prompts[1])
        self.assertNotIn(preamble, prompts[2])

    async def test_a_model_that_answers_in_round_two_stops_there(self):
        llm, result, _ = await _run(8, answer_from_call=2)

        self.assertEqual(len(llm.calls), 2)
        self.assertEqual(result["generated_response"], "Final answer after 2 calls.")
        self.assertTrue(all("wrapping up" not in p and "last round" not in p for p, _, _ in llm.calls))

    async def test_forty_rounds_behind_memory_never_hit_the_recursion_limit(self):
        llm, result, _ = await _run(40, with_memory=True)

        self.assertEqual(len(llm.calls), 40)
        self.assertFalse(llm.calls[-1][1])
        self.assertEqual(result["generated_response"], "Final answer after 40 calls.")

    async def test_a_steps_own_max_rounds_wins_over_the_graphs(self):
        llm, result, _ = await _run(8, step_rounds=3)

        self.assertEqual([bound for _, bound, _ in llm.calls], [True, True, False])
        self.assertIn("This is round 3 of 3. It is the last round", llm.calls[2][0])
        self.assertEqual(result["generated_response"], "Final answer after 3 calls.")

    async def test_max_rounds_one_answers_without_a_tool_round(self):
        llm, result, _ = await _run(8, step_rounds=1)

        self.assertEqual([bound for _, bound, _ in llm.calls], [False])
        self.assertEqual(result["generated_response"], "Final answer after 1 calls.")

    async def test_a_step_allowed_more_rounds_than_the_graph_never_hits_the_recursion_limit(self):
        llm, result, _ = await _run(2, step_rounds=12)

        self.assertEqual(len(llm.calls), 12)
        self.assertFalse(llm.calls[-1][1])
        self.assertEqual(result["generated_response"], "Final answer after 12 calls.")

    async def test_activity_events_carry_round_and_max_rounds(self):
        _, _, activity = await _run(3, record_activity=True)

        llm_ends = [e for e in activity if e["type"] == "step.end" and e["kind"] == "llm"]
        self.assertEqual([(e["round"], e["maxRounds"]) for e in llm_ends], [(1, 3), (2, 3), (3, 3)])
        self.assertEqual([e["outcome"] for e in llm_ends], ["tool_calls", "tool_calls", "answer"])


class HelperRoundsTest(unittest.IsolatedAsyncioTestCase):
    async def test_a_helper_with_max_four_follows_the_same_rules(self):
        llm = _ScriptedLLM()
        parent = {
            "customer_id": "cust-1", "client": "test", "data_type": "text",
            "llm_provider": "openai", "llm_model": "gpt-test", "llm_credentials": {},
            "scratch": {},
        }
        profile = {"name": "checker", "tools": ["write_todos"], "max_iterations": 4}
        with patch.object(llm_node_module, "_build_llm_and_structured", side_effect=llm.build), \
                patch.object(llm_node_module, "credentials_for", return_value={}):
            out = await run_subagent(parent, profile, "check the facts", depth=1)

        self.assertIsNone(out["error"])
        self.assertEqual(out["content"], "Final answer after 4 calls.")
        self.assertEqual([bound for _, bound, _ in llm.calls], [True, True, True, False])
        self.assertIn("This is round 1 of 4.", llm.calls[0][0])
        self.assertIn("This is round 2 of 4. Start wrapping up", llm.calls[1][0])
        self.assertIn("This is round 4 of 4. It is the last round", llm.calls[3][0])


if __name__ == "__main__":
    unittest.main()
