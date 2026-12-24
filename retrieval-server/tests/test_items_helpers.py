"""The helper library (HelperRoutesTest, the helper case of HelperProfileConfigTest):
the real helpers module over an in-memory store; each account is a partition,
its agents CustomerGraphs rows with their steps embedded."""
import json
import unittest

from tests.items_support import MemoryStorage

CHECKER = {"name": "checker", "description": "Checks one claim.", "vendor": "xai", "model": "grok-4.3",
           "tools": ["web_search"], "maxRounds": 4}


class FailingReads(MemoryStorage):
    """A store whose agent reads fail, as a throttled DynamoDB read does."""

    fail_graphs = False

    def query(self, account_id, table, **kwargs):
        if self.fail_graphs and table == "CustomerGraphs":
            raise RuntimeError("DynamoDB throttled the read")
        return super().query(account_id, table, **kwargs)


class HelpersCase(unittest.TestCase):
    def setUp(self):
        import reference

        self.storage = FailingReads()
        reference.seed(self.storage)

    def call(self, fn, *args):
        from items import helpers

        return getattr(helpers, fn)(self.storage, *args)

    def refused(self, fn, *args):
        from items.common import Refused

        with self.assertRaises(Refused) as caught:
            self.call(fn, *args)
        return caught.exception

    def agents(self, account, agents: dict):
        """graphId -> (name, helperIds its answering step lists), replacing the account's agents."""
        for row in self.storage.query(account, "CustomerGraphs"):
            self.storage.delete_item(account, "CustomerGraphs", {"graphId": row["graphId"]})
        for graph_id, (name, ids) in agents.items():
            config = json.dumps({"output_key": "generated_response", "helperIds": ids}, separators=(",", ":"))
            self.storage.put_item(account, "CustomerGraphs", {
                "graphId": graph_id, "name": name, "nodeIds": [f"N-{graph_id}"], "entryPoint": f"N-{graph_id}",
                "nodes": [{"nodeId": f"N-{graph_id}", "nodeType": "RESPONSE_GENERATOR", "name": "Agent", "config": config}]})


class HelperRoutesTest(HelpersCase):
    def test_create_list_get_update_and_delete_a_helper(self):
        helper = self.call("create", "A", CHECKER)
        self.assertTrue(helper["id"].startswith("HLP"))
        self.assertEqual("xai", helper["vendor"])
        self.assertEqual(["id", "name", "description", "prompt", "instructionId", "instructionVersion", "vendor", "model",
                          "tools", "maxRounds", "maxTurnTokens", "builtIn", "createdAt", "updatedAt", "usedBy"], list(helper))

        listed = self.call("listing", "A")["helpers"]
        self.assertEqual(["general", "Reviewer", "checker"], [h["name"] for h in listed])
        self.assertEqual([True, True, False], [h["builtIn"] for h in listed])

        self.assertEqual("checker", self.call("get", "A", helper["id"])["name"])
        updated = self.call("update", "A", helper["id"], {**CHECKER, "description": "Checks two claims."})
        self.assertEqual("Checks two claims.", updated["description"])
        self.assertEqual(helper["createdAt"], updated["createdAt"])

        self.assertIsNone(self.call("delete", "A", helper["id"]))
        self.assertEqual(404, self.refused("get", "A", helper["id"]).status)
        self.assertIsNotNone(self.storage.get_item("A", "ItemTombstones", {"tombstoneKey": f"CustomerHelpers#{helper['id']}"}))

    def test_built_ins_appear_for_every_account_and_cant_be_changed(self):
        for account in ("A", "B"):
            self.assertEqual(["general", "Reviewer"], [h["name"] for h in self.call("listing", account)["helpers"]])
        self.assertEqual("Reviewer", self.call("get", "A", "HLP_REVIEWER")["name"])
        self.assertEqual(403, self.refused("update", "A", "HLP_REVIEWER", CHECKER).status)
        self.assertEqual(403, self.refused("delete", "A", "HLP_GENERAL").status)

    def test_one_account_cant_read_change_or_delete_anothers_helper(self):
        helper_id = self.call("create", "A", CHECKER)["id"]
        self.assertEqual(404, self.refused("get", "B", helper_id).status)
        self.assertEqual(404, self.refused("update", "B", helper_id, CHECKER).status)
        self.assertEqual(404, self.refused("delete", "B", helper_id).status)
        self.assertFalse(any(h["id"] == helper_id for h in self.call("listing", "B")["helpers"]))
        self.assertEqual("checker", self.storage.get_item("A", "CustomerHelpers", {"helperId": helper_id})["name"])

    def test_used_by_follows_the_agents_and_a_helper_in_use_cant_be_deleted(self):
        helper_id = self.call("create", "A", CHECKER)["id"]
        self.agents("A", {"GR1": ("Simple", [helper_id]), "GR2": ("Reviewed", [helper_id, "HLP_REVIEWER"])})

        self.assertEqual(["Simple", "Reviewed"], [u["name"] for u in self.call("get", "A", helper_id)["usedBy"]])
        reviewer = next(h for h in self.call("listing", "A")["helpers"] if h["id"] == "HLP_REVIEWER")
        self.assertEqual(["GR2"], [u["agentId"] for u in reviewer["usedBy"]])

        refused = self.refused("delete", "A", helper_id)
        self.assertEqual(409, refused.status)
        self.assertEqual(["GR1", "GR2"], [u["agentId"] for u in refused.body()["usedBy"]])
        self.assertIsNotNone(self.storage.get_item("A", "CustomerHelpers", {"helperId": helper_id}))

        self.agents("A", {"GR2": ("Reviewed", [helper_id, "HLP_REVIEWER"])})
        self.assertEqual(["Reviewed"], [u["name"] for u in self.call("get", "A", helper_id)["usedBy"]])
        self.agents("A", {})
        self.call("delete", "A", helper_id)

    def test_a_delete_whose_usage_read_fails_keeps_the_helper(self):
        helper_id = self.call("create", "A", CHECKER)["id"]
        self.storage.fail_graphs = True
        with self.assertRaises(RuntimeError):
            self.call("delete", "A", helper_id)
        self.storage.fail_graphs = False
        self.assertIsNotNone(self.storage.get_item("A", "CustomerHelpers", {"helperId": helper_id}))

    def test_invalid_helpers_are_refused_with_what_to_fix(self):
        from items import agent_messages

        self.call("create", "A", CHECKER)
        cases = [
            ({"name": "", "description": "x"}, "A helper needs a name.", "HELPER_NAME_MISSING"),
            ({"name": "x", "description": ""}, "Say when to use the helper", "HELPER_DESCRIPTION_MISSING"),
            ({"name": "CHECKER", "description": "x"}, "There is already a helper named 'CHECKER'.", "HELPER_NAME_TAKEN"),
            ({"name": "reviewer", "description": "x"}, "There is already a helper named 'reviewer'.", "HELPER_NAME_TAKEN"),
            ({"name": "x", "description": "x", "tools": ["spawn_agent", "search_memories"]},
             "A helper can't use spawn_agent, search_memories.", "HELPER_TOOLS_NOT_ALLOWED"),
            ({"name": "x", "description": "x", "vendor": "xai"}, "A helper on its own vendor needs a model.",
             "HELPER_VENDOR_NEEDS_MODEL"),
            ({"name": "x", "description": "x", "maxRounds": 0}, "maxRounds must be between 1 and 100 (got 0).",
             "HELPER_MAX_ROUNDS_OUT_OF_RANGE"),
            ({"name": "bad/name", "description": "x"}, "A helper's name uses only letters", "HELPER_NAME_INVALID"),
        ]
        for body, message, code in cases:
            refused = self.refused("create", "A", body)
            self.assertEqual((400, code), (refused.status, refused.code), body)
            self.assertIn(message, agent_messages.english(refused.code, refused.params), body)

    def test_refusals_carry_the_code_and_params_the_apps_translate(self):
        helper_id = self.call("create", "A", CHECKER)["id"]
        self.agents("A", {"GR1": ("Simple", [helper_id])})

        self.assertEqual({"code": "HELPER_NOT_FOUND", "params": {"helperId": "HLPNOPE"}},
                         self.refused("get", "A", "HLPNOPE").body())
        self.assertEqual({"code": "HELPER_BUILT_IN_READ_ONLY"}, self.refused("update", "A", "HLP_REVIEWER", CHECKER).body())
        in_use = self.refused("delete", "A", helper_id)
        self.assertEqual(409, in_use.status)
        self.assertEqual({"code": "HELPER_IN_USE", "params": {"count": "1"},
                          "usedBy": [{"agentId": "GR1", "name": "Simple"}]}, in_use.body())
        self.assertEqual({"code": "HELPER_NAME_TAKEN", "params": {"name": "checker"}},
                         self.refused("create", "A", CHECKER).body())

    def test_a_body_that_isnt_a_helper_request_is_refused(self):
        for body in (None, {}, {"name": 5}, {"name": "x", "tools": "web_search"}, {"name": "x", "maxRounds": "4"}):
            refused = self.refused("create", "A", body)
            self.assertEqual((400, "INVALID_REQUEST_FORMAT"), (refused.status, refused.code), body)

    def test_a_helper_names_an_instruction_the_account_has(self):
        self.storage.put_item("A", "Instructions", {"instructionKey": "INS-1#0000000002", "instructionId": "INS-1",
                                                    "creator": "A", "name": "Careful", "instructions": "x", "version": 2})
        made = self.call("create", "A", {**CHECKER, "instructionId": " INS-1 "})
        self.assertEqual(("INS-1", None), (made["instructionId"], made["instructionVersion"]))
        self.assertEqual("HELPER_INSTRUCTION_NOT_FOUND",
                         self.refused("create", "A", {**CHECKER, "name": "b", "instructionId": "INS-9"}).code)
        self.assertEqual({"code": "HELPER_INSTRUCTION_VERSION_NOT_FOUND", "params": {"instructionId": "INS-1", "version": "3"}},
                         self.refused("create", "A", {**CHECKER, "name": "c", "instructionId": "INS-1",
                                                      "instructionVersion": 3}).body())


class HelperRowsTest(HelpersCase):
    def test_built_ins_are_system_rows_the_engine_reads(self):
        from graph import helper_loader

        row = self.storage.get_item("System", "CustomerHelpers", {"helperId": "HLP_REVIEWER"})
        self.assertEqual("Reviewer", row["name"])
        profile = helper_loader._profile(row)
        self.assertEqual(6, profile["max_iterations"])
        self.assertEqual(["search_knowledge_base", "web_search"], profile["tools"])

    def test_seeding_rewrites_only_what_changed_and_drops_former_built_ins(self):
        import reference
        from items import helpers

        before = self.storage.get_item("System", "CustomerHelpers", {"helperId": "HLP_GENERAL"})
        self.storage.put_item("System", "CustomerHelpers", {"helperId": "HLP_OLD", "name": "old", "tools": []})
        self.storage.put_item("System", "CustomerHelpers", {**before, "description": "changed"})
        helpers.seed_builtins(self.storage, reference.builtin_helpers())
        self.assertIsNone(self.storage.get_item("System", "CustomerHelpers", {"helperId": "HLP_OLD"}))
        after = self.storage.get_item("System", "CustomerHelpers", {"helperId": "HLP_GENERAL"})
        self.assertNotEqual("changed", after["description"])
        self.assertEqual(before["createdAt"], after["createdAt"])
        reviewer = self.storage.get_item("System", "CustomerHelpers", {"helperId": "HLP_REVIEWER"})
        helpers.seed_builtins(self.storage, reference.builtin_helpers())
        self.assertEqual(reviewer, self.storage.get_item("System", "CustomerHelpers", {"helperId": "HLP_REVIEWER"}))

    def test_an_llm_step_may_list_only_its_owners_helpers_and_the_built_ins(self):
        self.storage.put_item("CU1", "CustomerHelpers", {"helperId": "HLPMINE", "name": "mine", "tools": []})
        self.assertTrue(self.call("is_usable_by", "CU1", "HLPMINE"))
        self.assertTrue(self.call("is_usable_by", "CU1", "HLP_REVIEWER"))
        self.assertFalse(self.call("is_usable_by", "CU1", "HLPTHEIRS"))
        self.assertFalse(self.call("is_usable_by", "CU2", "HLPMINE"))

    def test_an_agent_listing_another_accounts_helper_is_refused(self):
        from items import agents
        from items.common import Refused

        self.storage.put_item("CU1", "CustomerHelpers", {"helperId": "HLPMINE", "name": "mine", "tools": []})

        def request(ids):
            config = json.dumps({"output_key": "generated_response", "helperIds": ids}, separators=(",", ":"))
            return {"name": "Helpers", "maxIterations": 10, "entryPoint": "a", "isDefault": False,
                    "edges": '{"edges":[{"from":"a","to":"__end__"}]}', "layout": None, "inputName": None, "category": None,
                    "nodes": [{"tempId": "a", "nodeType": "RESPONSE_GENERATOR", "name": "Agent", "config": config}]}

        agents.create_graph_agent(self.storage, "CU1", request(["HLPMINE", "HLP_REVIEWER"]), author_id="CU1")
        with self.assertRaises(Refused) as caught:
            agents.create_graph_agent(self.storage, "CU1", request(["HLPMINE", "HLPTHEIRS"]), author_id="CU1")
        self.assertEqual(("AGENT_NODE_HELPER_UNKNOWN", "HLPTHEIRS"), (caught.exception.code,
                                                                      caught.exception.params["helperId"]))

    def test_config_reads_and_matching(self):
        from items import helpers

        self.assertEqual(["a", "b", "c"], helpers.helper_ids_of('{"helperIds":["a","b"],"helper":"c"}'))
        self.assertEqual(["a"], helpers.helper_ids_of({"helperIds": ["a"], "helper": "a"}))
        self.assertEqual([], helpers.helper_ids_of("not json"))
        self.assertEqual(["5"], helpers.callable_helper_ids_of('{"helperIds":[5,null]}'))
        a = helpers.helper(id="H1", name="Fact Checker", description="d", tools=["web_search"])
        self.assertTrue(helpers.same_helper(a, helpers.helper(id="H2", name="fact checker", description="d",
                                                              tools=["web_search"], createdAt="x")))
        self.assertFalse(helpers.same_helper(a, {**a, "maxRounds": 3}))
        self.assertEqual("x (3)", helpers.free_name("x", [helpers.helper(name="X"), helpers.helper(name="x (2)")]))


if __name__ == "__main__":
    unittest.main()
