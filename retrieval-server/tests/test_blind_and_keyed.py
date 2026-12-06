"""For each "blind" results and "minKeyedVendors", and an LLM step running as
a library helper: the generic pieces the claim comparison template uses."""
import json
import unittest
from unittest.mock import patch

from activity.recorder import ActivityRecorder, value_routes
from graph import for_each, helper_loader
from graph.nodes.llm_node import _render_template

ANSWERS = [
    {"item": {"vendor": "openai", "model": "gpt-5.4-nano"},
     "result": {"answer": "As OpenAI's gpt-5.4-nano I'd say the Eiffel Tower is 330 m tall.",
                "claims": [{"claim": "The Eiffel Tower is 330 m tall.", "source": "OpenAI training data"}]}},
    {"item": {"vendor": "xai", "model": "grok-4.3"},
     "result": {"answer": "Grok here: it is 324 metres, built 1887-1889.",
                "claims": [{"claim": "The Eiffel Tower is 324 m tall.", "source": "xAI"}]}},
    {"item": {"vendor": "anthropic", "model": "claude-sonnet-4-6"},
     "result": {"answer": "Claude: 330 metres including antennas.", "claims": []}},
    {"item": {"vendor": "mistral", "model": "mistral-small-latest"}, "error": "RateLimitError: slow down"},
]
NAMES = ["openai", "gpt-5.4-nano", "xai", "grok-4.3", "grok", "anthropic", "claude-sonnet-4-6", "mistral"]


class BlindTest(unittest.TestCase):
    def test_align_input_holds_no_vendor_names_and_a_shuffled_order(self):
        shown, key = for_each.blind(ANSWERS, "turn-3:per_vendor")
        state = {"scratch": {"answers_blind": shown}, "original_query": "How tall is the Eiffel Tower?"}
        text = _render_template("Question: {original_query}\n\nAnswers:\n{answers_blind}", state)
        for name in NAMES:
            self.assertNotIn(name.lower(), text.lower(), name)
        self.assertNotIn("claude", text.lower())
        self.assertIn("[hidden]", text)
        # Labels run A, B, C in the order shown, and the order isn't the items' order.
        self.assertEqual(["Answer A", "Answer B", "Answer C"], [s["label"] for s in shown])
        order = [key[s["label"]]["vendor"] for s in shown]
        self.assertEqual(["anthropic", "xai", "openai"], order)

    def test_the_shuffle_is_the_same_for_a_turn_and_differs_between_turns(self):
        first, _ = for_each.blind(ANSWERS, "turn-1:per_vendor")
        again, _ = for_each.blind(ANSWERS, "turn-1:per_vendor")
        self.assertEqual(first, again)
        orders = {json.dumps([s["result"]["answer"] for s in for_each.blind(ANSWERS, f"turn-{i}:per_vendor")[0]])
                  for i in range(12)}
        self.assertGreater(len(orders), 1)

    def test_the_seed_is_the_runs_id_so_try_it_runs_and_regenerations_differ(self):
        durable = {"configurable": {"thread_id": "test_CU1_abc"}}
        self.assertEqual("test_CU1_abc", for_each.shuffle_seed({"turn_id": None}, durable))
        self.assertEqual("turn-7", for_each.shuffle_seed({"turn_id": "turn-7"}, {}))
        self.assertNotEqual(for_each.shuffle_seed({}, {}), for_each.shuffle_seed({}, {}))

    def test_failed_branches_are_left_out_and_the_key_maps_every_label_back(self):
        shown, key = for_each.blind(ANSWERS, "t:f")
        self.assertEqual(3, len(shown))
        self.assertNotIn("mistral", json.dumps(key))
        self.assertEqual({"openai", "xai", "anthropic"}, {item["vendor"] for item in key.values()})


class KeyedVendorsTest(unittest.TestCase):
    NODES = [{"nodeId": "F", "nodeType": "FOR_EACH", "config": {
        "items": [{"vendor": "openai", "model": "gpt-5.4-nano"}, {"vendor": "mistral", "model": "mistral-small-latest"}],
        "steps": ["A"], "saves": "answers", "minKeyedVendors": 2}}]

    def _keys(self, *have):
        return patch("graph.for_each.resolve_credentials",
                     side_effect=lambda customer, provider: {f"{provider}_api_key": "k"} if provider in have else {})

    def test_too_few_vendors_with_keys_stops_the_run_before_any_call(self):
        with self._keys("openai"):
            problem = for_each.preflight(self.NODES, "CU1")
        self.assertEqual(problem, {
            "error": "Step 'F' needs answers from at least 2 vendors with a key; this account has 1: OpenAI. "
                     "Add a key for Mistral in Settings, or change the step's vendors.",
            "code": "FOR_EACH_NEEDS_KEYS",
            "params": {"step": "F", "needed": "2", "count": "1", "keyed": "OpenAI", "missing": "Mistral"},
        })

    def test_an_account_without_any_of_the_keys_gets_its_own_message(self):
        with self._keys():
            problem = for_each.preflight(self.NODES, "CU1")
        self.assertEqual(problem["code"], "FOR_EACH_NEEDS_KEYS_NONE_KEYED")
        self.assertEqual(problem["params"], {"step": "F", "needed": "2", "missing": "Mistral, OpenAI"})
        self.assertEqual(problem["error"], "Step 'F' needs answers from at least 2 vendors with a key; this account "
                                           "has 0. Add a key for Mistral, OpenAI in Settings, or change the step's vendors.")

    def test_a_step_with_fewer_vendors_than_it_needs_asks_for_another_vendor(self):
        nodes = [{"nodeId": "F", "nodeType": "FOR_EACH", "name": "Compare", "config": {
            "items": [{"vendor": "openai", "model": "gpt-5.4-nano"}], "steps": ["A"], "saves": "s", "minKeyedVendors": 2}}]
        with self._keys("openai"):
            problem = for_each.preflight(nodes, "CU1")
        self.assertEqual(problem["code"], "FOR_EACH_NEEDS_KEYS_ANOTHER_VENDOR")
        self.assertEqual(problem["error"], "Step 'Compare' needs answers from at least 2 vendors with a key; this "
                                           "account has 1: OpenAI. Add a key for another vendor in Settings, or "
                                           "change the step's vendors.")

    def test_enough_keys_passes_and_items_without_a_key_are_left_out(self):
        with self._keys("openai", "mistral"):
            self.assertIsNone(for_each.preflight(self.NODES, "CU1"))
        spec = for_each.specs(self.NODES)["F"]
        items = spec["items"] + [{"vendor": "xai", "model": "grok-4.3"}]
        with self._keys("openai", "xai"):
            kept = for_each.keyed_items(spec, items, "CU1")
        self.assertEqual(["openai", "xai"], [i["vendor"] for i in kept])

    def test_a_for_each_without_min_keyed_vendors_is_never_checked(self):
        nodes = [{"nodeId": "F", "nodeType": "FOR_EACH", "config": {"items": [{"vendor": "openai"}], "steps": ["A"], "saves": "s"}}]
        with patch("graph.for_each.resolve_credentials") as creds:
            self.assertIsNone(for_each.preflight(nodes, "CU1"))
        creds.assert_not_called()


REVIEWER = {"customerId": "System", "helperId": "HLP_REVIEWER", "name": "Reviewer", "description": "Reviews a draft.",
            "prompt": "You review a draft answer.", "tools": ["web_search"], "maxRounds": 6}


class RunsAsHelperTest(unittest.TestCase):
    def _attach(self, configs):
        types = {node_id: "QUERY_ANALYZER" for node_id in configs} | {"T": "TOOL_EXECUTOR"}
        configs = {**configs, "T": {"tools": []}}
        with patch.object(helper_loader, "_rows", return_value={"HLP_REVIEWER": REVIEWER}):
            helper_loader.attach_helpers("CU1", types, configs)
        return configs

    def test_a_step_runs_with_the_helpers_instruction_and_round_cap(self):
        configs = self._attach({"R": {"helper": "HLP_REVIEWER", "output_key": "verdict"}})
        self.assertEqual("You review a draft answer.", configs["R"]["system_prompt"])
        self.assertEqual(6, configs["R"]["max_rounds"])
        self.assertEqual("Reviewer", configs["R"]["helper_name"])
        # Running as a helper doesn't make it one the agent may call.
        self.assertNotIn("subagents", configs["T"])

    def test_the_steps_own_settings_win(self):
        configs = self._attach({"R": {"helper": "HLP_REVIEWER", "system_prompt": "Mine.", "vendor": "xai", "model_override": "grok-4.3"}})
        self.assertEqual("Mine.", configs["R"]["system_prompt"])
        self.assertEqual("grok-4.3", configs["R"]["model_override"])


class RouteTakenTest(unittest.TestCase):
    GRAPH = {"edges": json.dumps({"edges": [], "conditional_edges": [
        {"from": "R", "condition_key": "verdict", "condition_type": "value",
         "routes": {"approved": "__end__", "fixable": "V", "unsafe": "V"}},
        {"from": "A", "condition_type": "tool_route", "routes": {"builtin": "T", "caller": "__end__", "none": "__end__"}},
    ]})}

    def _end_of(self, output):
        recorder = ActivityRecorder(node_type_map={"R": "QUERY_ANALYZER", "V": "RESPONSE_GENERATOR"},
                                    node_name_map={"R": "Reviewer", "V": "Revise"},
                                    routes=value_routes(self.GRAPH), clock=lambda: 0.0)
        meta = {"langgraph_node": "R"}
        recorder.observe({"event": "on_chain_start", "name": "R", "run_id": "1", "metadata": meta})
        events = recorder.observe({"event": "on_chain_end", "name": "R", "run_id": "1", "metadata": meta,
                                   "data": {"output": output}})
        return [e for e in events if e["type"] == "step.end"][0]

    def test_tool_loops_are_not_routes(self):
        self.assertEqual({"R"}, set(value_routes(self.GRAPH)))

    def test_the_step_end_names_the_value_and_where_the_run_went(self):
        self.assertEqual({"key": "verdict", "value": "approved", "to": "End"},
                         self._end_of({"scratch": {"verdict": "approved", "issues": ""}})["route"])
        self.assertEqual({"key": "verdict", "value": "fixable", "to": "Revise"},
                         self._end_of({"scratch": {"verdict": "fixable"}})["route"])
        self.assertNotIn("route", self._end_of({"scratch": {"issues": "x"}}))


class BranchSourcesTest(unittest.TestCase):
    def test_each_branch_numbers_its_sources_after_the_ones_before_and_its_markers_follow(self):
        first, renumber = for_each._renumbered([{"index": 3, "url": "a"}, {"index": 4, "url": "b"}], 2)
        self.assertEqual([3, 4], [s["index"] for s in first])
        self.assertEqual({}, renumber)
        second, renumber = for_each._renumbered([{"index": 3, "url": "c"}], 4)
        self.assertEqual([5], [s["index"] for s in second])
        self.assertEqual({"finding": "Britannica says 330 m [5].", "citations": "[5] [9]"},
                         for_each._remark({"finding": "Britannica says 330 m [3].", "citations": "[3] [9]"}, renumber))


if __name__ == "__main__":
    unittest.main()
