"""
Helpers from the account's helper library: an LLM step lists helperIds, the
run loads exactly those for the requesting account (its own rows, then the
built-ins) and hands them to the Tools step, with no implicit general helper.

Run with `python -m unittest tests.test_helper_library`.
"""
import unittest
from unittest.mock import patch

import graph.helper_loader as helper_loader
from graph.nodes.llm_node import _subagent_listing
from graph.spawn_tool import SpawnAgentTool
from graph.subagent import GENERAL_PROFILE, resolve_profile
from graph_tools.base import ToolContext


class _FakeTable:
    """batch_get_item over an in-memory CustomerHelpers table."""

    def __init__(self, rows: list[dict]):
        self.rows = {(r["customerId"], r["helperId"]): r for r in rows}
        self.requested_keys = []

    def batch_get_item(self, RequestItems):
        keys = RequestItems[helper_loader.HELPERS_TABLE]["Keys"]
        self.requested_keys.extend(keys)
        found = [self.rows[(k["customerId"], k["helperId"])] for k in keys if (k["customerId"], k["helperId"]) in self.rows]
        return {"Responses": {helper_loader.HELPERS_TABLE: found}}


_ROWS = [
    {"customerId": "CU_A", "helperId": "HLP1", "name": "checker", "description": "checks facts",
     "vendor": "xai", "model": "grok-4.3", "tools": ["web_search"], "maxRounds": 4, "maxTurnTokens": 9000},
    {"customerId": "CU_A", "helperId": "HLP2", "name": "writer", "description": "writes", "prompt": "Write well."},
    {"customerId": "CU_B", "helperId": "HLPB", "name": "theirs", "description": "account B's"},
    {"customerId": "System", "helperId": "HLP_REVIEWER", "name": "Reviewer", "description": "reviews",
     "tools": ["web_search"], "maxRounds": 6},
]


def _load(customer_id, ids):
    table = _FakeTable(_ROWS)
    with patch.object(helper_loader, "_get_dynamodb", return_value=table):
        return helper_loader.load_helpers(customer_id, ids), table


class LoadHelpersTest(unittest.TestCase):
    def test_own_and_built_in_helpers_load_in_order_as_runtime_profiles(self):
        profiles, _ = _load("CU_A", ["HLP_REVIEWER", "HLP1", "HLP2"])
        self.assertEqual([p["name"] for p in profiles], ["Reviewer", "checker", "writer"])
        self.assertEqual(profiles[1], {
            "name": "checker", "description": "checks facts", "tools": ["web_search"],
            "vendor": "xai", "model": "grok-4.3", "max_iterations": 4, "max_turn_tokens": 9000,
        })
        self.assertEqual(profiles[2]["prompt"], "Write well.")

    def test_another_accounts_helper_is_never_requested_or_used(self):
        profiles, table = _load("CU_A", ["HLPB", "HLP1"])
        self.assertEqual([p["name"] for p in profiles], ["checker"])
        self.assertEqual({k["customerId"] for k in table.requested_keys}, {"CU_A", "System"})

    def test_no_ids_reads_nothing(self):
        profiles, table = _load("CU_A", [])
        self.assertEqual(profiles, [])
        self.assertEqual(table.requested_keys, [])


class AttachHelpersTest(unittest.TestCase):
    def _attach(self, configs):
        types = {"NODagent": "RESPONSE_GENERATOR", "NODtools": "TOOL_EXECUTOR"}
        table = _FakeTable(_ROWS)
        with patch.object(helper_loader, "_get_dynamodb", return_value=table):
            helper_loader.attach_helpers("CU_A", types, configs)
        return configs

    def test_the_tools_step_gets_exactly_the_listed_helpers_and_spawn_agent(self):
        tools_cfg = {"tools": ["write_todos"]}
        configs = self._attach({
            "NODagent": {"output_key": "generated_response", "helperIds": ["HLP1", "HLP_REVIEWER"]},
            "NODtools": tools_cfg, "TOOL_EXECUTOR": tools_cfg,
        })
        tools = configs["NODtools"]
        self.assertEqual([p["name"] for p in tools["subagents"]], ["checker", "Reviewer"])
        self.assertTrue(tools[helper_loader.LIBRARY_ONLY_KEY])
        self.assertEqual(tools["tools"], ["write_todos", "spawn_agent"])
        self.assertIs(configs["TOOL_EXECUTOR"], tools)
        self.assertNotIn("subagents", tools_cfg)  # the loaded config is untouched

    def test_a_library_helper_added_to_an_unmigrated_agent_keeps_its_inline_helpers_and_general(self):
        tools_cfg = {"tools": ["spawn_agent"], "subagents": [{"name": "inline-old"}, {"name": "checker", "description": "mine"}]}
        configs = self._attach({
            "NODagent": {"output_key": "generated_response", "helperIds": ["HLP1"]},
            "NODtools": tools_cfg,
        })
        tools = configs["NODtools"]
        self.assertEqual([p["name"] for p in tools["subagents"]], ["checker", "inline-old"])
        self.assertEqual(tools["subagents"][0]["description"], "checks facts")  # the library's checker wins
        self.assertNotIn(helper_loader.LIBRARY_ONLY_KEY, tools)
        self.assertIn("- general:", _subagent_listing({"node_configs": {"NODtools": tools}}))

    def test_an_unlisted_tools_step_gets_spawn_agent_with_every_built_in(self):
        from graph.tools_runtime import all_builtin_tool_names

        configs = self._attach({
            "NODagent": {"output_key": "generated_response", "helperIds": ["HLP1"]},
            "NODtools": {},
        })
        self.assertEqual(configs["NODtools"]["tools"], [*all_builtin_tool_names(), "spawn_agent"])

    def test_a_graph_without_helper_ids_is_left_alone(self):
        tools_cfg = {"tools": ["write_todos"], "subagents": [{"name": "inline"}]}
        configs = self._attach({"NODagent": {"output_key": "generated_response"}, "NODtools": tools_cfg})
        self.assertIs(configs["NODtools"], tools_cfg)


class ExactlyThoseHelpersTest(unittest.IsolatedAsyncioTestCase):
    def test_the_listing_names_only_library_helpers(self):
        state = {"node_configs": {"NODtools": {"subagents": [{"name": "checker", "description": "checks"}],
                                               "library_helpers_only": True}}}
        listing = _subagent_listing(state)
        self.assertIn("- checker: checks", listing)
        self.assertNotIn("- general:", listing)

    def test_inline_profiles_still_get_the_implicit_general_helper(self):
        state = {"node_configs": {"NODtools": {"subagents": [{"name": "checker", "description": "checks"}]}}}
        self.assertIn("- general:", _subagent_listing(state))

    def test_general_resolves_only_when_listed_or_implicit(self):
        listed = [{"name": "general", "description": "mine"}]
        self.assertIs(resolve_profile(listed, None, implicit_general=False), listed[0])
        self.assertIsNone(resolve_profile([], None, implicit_general=False))
        self.assertIs(resolve_profile([], None), GENERAL_PROFILE)

    async def test_spawning_an_unlisted_helper_is_refused(self):
        context = ToolContext(customer_id="CU_A", store=None, runtime={
            "depth": 0, "spawn": lambda *a: None, "library_only": True,
            "subagents": [{"name": "checker", "description": "checks"}],
        })
        result = await SpawnAgentTool().run({"purpose": "x", "prompt": "do it"}, context)
        self.assertEqual(result.content, "Error: unknown agent_type 'general'. Available: checker.")


if __name__ == "__main__":
    unittest.main()
