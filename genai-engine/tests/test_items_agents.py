"""Agents in the proxy's shapes (GraphService): the Kotlin cases of
ForkAgentTest, AgentCodeCategoryTest, AgentTempIdRemapTest, AgentOwnToolsTest,
GetCustomerAgentsTest and AgentVersionsTest that apply to one partition's
store, plus the System agents seeded from the reference data."""
import uuid
import json
import unittest

from tests.items_support import MemoryStorage

CODING = json.dumps({"agent": "claude-code", "workspace": "repo", "input_template": "{original_query}"},
                    separators=(",", ":"))
ANSWER = '{"output_key":"generated_response","input_template":"{coding_result}"}'
PLAIN = '{"output_key":"generated_response","input_template":"{original_query}"}'
CODE_STEPS = [{"tempId": "code", "nodeType": "CODING_AGENT", "name": "Code", "config": CODING},
              {"tempId": "answer", "nodeType": "RESPONSE_GENERATOR", "name": "Answer", "config": ANSWER}]
CODE_EDGES = '{"edges":[{"from":"code","to":"answer"},{"from":"answer","to":"__end__"}]}'
PLAIN_STEPS = [{"tempId": "answer", "nodeType": "RESPONSE_GENERATOR", "name": "Answer", "config": PLAIN}]
PLAIN_EDGES = '{"edges":[{"from":"answer","to":"__end__"}]}'


class AgentsCase(unittest.TestCase):
    def setUp(self):
        import reference

        self.storage = MemoryStorage()
        reference.seed(self.storage)

    def create(self, nodes, edges, category=None, owner="CU1", **extra):
        from items import agents

        body = {"name": "Agent", "maxIterations": 5, "entryPoint": nodes[0]["tempId"], "isDefault": False,
                "edges": edges, "nodes": nodes, **({"category": category} if category is not None else {}), **extra}
        return agents.create(self.storage, owner, body, author_id=owner)

    def update(self, graph_id, body, owner="CU1"):
        from items import agents

        return agents.update_agent(self.storage, owner, graph_id, body, author_id=owner)

    def row(self, graph_id, owner="CU1"):
        return self.storage.get_item(owner, "CustomerGraphs", {"graphId": graph_id})

    def versions(self, graph_id, owner="CU1"):
        from items import versions

        return sorted(versions.versions_of(self.storage, owner, "agents", graph_id), key=lambda r: r["version"])

    def system_agent(self, graph_id, name, *, version=3, category=None, is_default=False, input_name=None):
        """A System agent as the reference seeds one: one LLM step."""
        row = {"graphId": graph_id, "version": 0, "name": name, "isDefault": is_default, "nodeIds": ["NODSYS"],
               "edges": '{"edges":[{"from":"NODSYS","to":"__end__"}]}', "entryPoint": "NODSYS", "maxIterations": 5,
               "latestVersion": version, "createdAt": "2026-01-01T00:00:00Z", "updatedAt": "2026-01-01T00:00:00Z",
               "nodes": [{"nodeId": "NODSYS", "nodeType": "RESPONSE_GENERATOR", "name": "Answer", "config": PLAIN}]}
        if category:
            row["category"] = category
        if input_name:
            row["inputName"] = input_name
        self.storage.put_item("System", "CustomerGraphs", row)
        return row

    def refused(self, code, fn, *args, **kwargs):
        from items.common import Refused

        with self.assertRaises(Refused) as caught:
            fn(*args, **kwargs)
        self.assertEqual(caught.exception.code, code)
        return caught.exception

    def invalid(self, fn, *args, **kwargs):
        from items.agent_validation import Invalid

        with self.assertRaises(Invalid) as caught:
            fn(*args, **kwargs)
        return caught.exception.issues


class SystemAgentsTest(AgentsCase):
    def test_the_bundled_code_agents_are_system_agents_every_partition_lists(self):
        from items import agents

        listed = agents.listing(self.storage, "local")["agents"]
        ids = [a["graphId"] for a in listed]
        self.assertTrue({"bundled:claude-code", "bundled:codex", "bundled:opencode"} <= set(ids))
        claude = next(a for a in listed if a["graphId"] == "bundled:claude-code")
        self.assertEqual((claude["isSystem"], claude["category"], claude["isDefault"]), (True, "CODE", False))
        self.assertEqual(agents.get_agent(self.storage, "cust-1", "bundled:codex")["name"], "Codex")

    def test_seeding_is_once_per_reference_version_and_the_engine_reads_the_rows(self):
        import reference
        from ports import partition

        self.assertFalse(reference.seed(self.storage))
        with partition.use("local"):
            record, nodes = self.storage.graph_by_id("bundled:opencode")
        self.assertEqual((record["customerId"], nodes[0]["nodeType"]), ("System", "CODING_AGENT"))
        self.storage.put_item("System", "ReferenceData", {"name": "reference", "version": "older"})
        self.system_agent("GRP-GONE", "Gone")
        self.assertTrue(reference.seed(self.storage))
        self.assertIsNone(self.storage.get_item("System", "CustomerGraphs", {"graphId": "GRP-GONE"}))

    def test_each_bundled_template_is_the_system_agent_its_spec_builds_and_lists_as_a_template(self):
        import reference
        from items import agents

        stored = {a["graphId"]: a for a in reference.system_agents()}
        for file, text in reference.agent_templates():
            built = agents.template_agent(self.storage, file, text, "2026-12-23T00:00:00Z")
            self.assertEqual(stored[built["graphId"]], built, f"rebuild engine/reference/agents from {file}")
            listed = agents.get_agent(self.storage, "local", built["graphId"])
            self.assertEqual((listed["isTemplate"], listed["isSystem"]), (True, True))

    def test_the_default_chat_agent_is_seeded_as_the_cloud_published_it(self):
        """UA-667: the System default is the cloud's default Chat agent (memory, an LLM step with the built-in tools),
        so the picker shows it and a turn without a pick runs it."""
        import reference
        from items import agents

        default = [a for a in reference.system_agents() if a["isDefault"]]
        self.assertEqual([a["graphId"] for a in default], [agents.seeded_id("GRP", "system-agent", "chat")])
        listed = agents.listing(self.storage, "local")["agents"]
        self.assertEqual((listed[0]["graphId"], listed[0]["isDefault"], listed[0]["isSystem"], listed[0]["category"]),
                         (default[0]["graphId"], True, True, "CONVERSATION"))
        self.assertEqual([n["nodeType"] for n in listed[0]["nodes"]], ["MEMORY", "RESPONSE_GENERATOR", "TOOL_EXECUTOR"])
        self.assertEqual(sum(1 for a in listed if a["isDefault"]), 1)

    def test_the_system_default_comes_first_then_own_agents_then_the_other_system_agents(self):
        from items import agents

        own = self.create(PLAIN_STEPS, PLAIN_EDGES)
        ids = [a["graphId"] for a in agents.listing(self.storage, "CU1")["agents"]]
        self.assertEqual(ids[:2], [agents.seeded_id("GRP", "system-agent", "chat"), own["graphId"]])
        self.assertIn("bundled:claude-code", ids[2:])

    def test_the_list_filters_by_category_when_asked(self):
        from items import agents

        self.create(PLAIN_STEPS, PLAIN_EDGES)
        code = agents.listing(self.storage, "CU1", "code")["agents"]
        self.assertTrue(code and all(a["category"] == "CODE" for a in code))

    def test_another_partitions_agent_reads_as_not_found(self):
        from items import agents

        mine = self.create(PLAIN_STEPS, PLAIN_EDGES)
        self.refused("AGENT_GRAPH_NOT_FOUND", agents.get_agent, self.storage, "CU2", mine["graphId"])


class CreateTest(AgentsCase):
    def test_a_new_agent_gets_real_ids_and_its_first_version(self):
        agent = self.create(CODE_STEPS, CODE_EDGES)
        self.assertEqual(uuid.UUID(agent["graphId"]).version, 4)
        self.assertTrue(all(n["nodeId"].startswith("NOD") for n in agent["nodes"]))
        code, answer = (n["nodeId"] for n in agent["nodes"])
        self.assertEqual(agent["entryPoint"], code)
        self.assertEqual(json.loads(agent["edges"])["edges"], [{"from": code, "to": answer}, {"from": answer, "to": "__end__"}])
        [version] = self.versions(agent["graphId"])
        self.assertEqual((version["version"], version["reason"]), (1, "CREATED"))
        self.assertEqual(json.loads(version["snapshot"])["entryPoint"], code)
        self.assertEqual((agent["version"], agent["isSystem"], agent["usageCount"]), (1, False, 0))

    def test_creating_an_agent_keeps_a_route_label_and_a_condition_key_that_equal_a_temp_id(self):
        agent = self.create(
            [{"tempId": "topic", "nodeType": "QUERY_ANALYZER", "name": "Classify", "config": '{"output_key":"topic"}'},
             {"tempId": "billing", "nodeType": "RESPONSE_GENERATOR", "name": "Billing",
              "config": '{"output_key":"generated_response","input_template":"{topic}"}'},
             {"tempId": "other", "nodeType": "RESPONSE_GENERATOR", "name": "Other",
              "config": '{"output_key":"generated_response","input_template":"{topic}"}'}],
            '{"edges":[{"from":"billing","to":"__end__"},{"from":"other","to":"__end__"}],'
            '"conditional_edges":[{"from":"topic","condition_key":"topic","condition_type":"value",'
            '"routes":{"billing":"billing","__default__":"other"}}]}',
            layout='{"positions":{"topic":{"x":0,"y":0},"billing":{"x":1,"y":1},"other":{"x":2,"y":2},'
                   '"__end__":{"x":3,"y":3}}}')
        ids = {n["name"]: n["nodeId"] for n in agent["nodes"]}
        topic, billing, other = ids["Classify"], ids["Billing"], ids["Other"]
        route = json.loads(agent["edges"])["conditional_edges"][0]
        self.assertEqual((route["from"], route["condition_key"]), (topic, "topic"))
        self.assertEqual(route["routes"], {"billing": billing, "__default__": other})
        self.assertEqual(set(json.loads(agent["layout"])["positions"]), {topic, billing, other, "__end__"})

    def test_a_step_of_a_removed_type_is_refused_and_nothing_is_written(self):
        self.refused("AGENT_NODE_TYPE_UNKNOWN", self.create,
                     [{"tempId": "a", "nodeType": "WEB_SEARCH", "name": "Search", "config": "{}"}],
                     '{"edges":[{"from":"a","to":"__end__"}]}')
        self.assertEqual(self.storage.query("CU1", "CustomerGraphs"), [])

    def test_a_human_check_step_is_accepted(self):
        agent = self.create(
            [{"tempId": "ask", "nodeType": "HUMAN_INPUT", "name": "Ask", "config": '{"output_key":"answer"}'},
             {"tempId": "reply", "nodeType": "RESPONSE_GENERATOR", "name": "Reply",
              "config": '{"output_key":"generated_response","input_template":"{answer}"}'}],
            '{"edges":[{"from":"ask","to":"reply"},{"from":"reply","to":"__end__"}]}')
        self.assertEqual([n["nodeType"] for n in agent["nodes"]], ["HUMAN_INPUT", "RESPONSE_GENERATOR"])

    def test_three_problems_are_one_refusal_listing_all_three_and_nothing_is_written(self):
        from items import agent_validation

        issues = self.invalid(self.create, PLAIN_STEPS, PLAIN_EDGES, maxIterations=0, entryPoint="nope")
        self.assertGreaterEqual(len(issues), 2)
        body = agent_validation.error_body(issues)
        self.assertEqual((body["error"], body["code"]), (issues[0]["message"], issues[0]["code"]))
        self.assertEqual(self.storage.query("CU1", "CustomerGraphs"), [])

    def test_a_body_of_the_wrong_shape_is_a_bad_request(self):
        from items import agents

        for body in (None, [], {"name": "A"}, {"name": 1, "entryPoint": "a", "edges": "{}", "nodes": []}):
            self.refused("INVALID_REQUEST_FORMAT", agents.create, self.storage, "CU1", body, author_id="CU1")

    def test_temp_ids_are_checked(self):
        bad = [({"tempId": "a b"}, "AGENT_TEMP_ID_INVALID"), ({"tempId": "__end__"}, "AGENT_TEMP_ID_RESERVED"),
               ({"name": " "}, "AGENT_NODE_NAME_MISSING"), ({"nodeType": ""}, "AGENT_NODE_TYPE_MISSING")]
        for change, code in bad:
            step = {**PLAIN_STEPS[0], **change}
            self.refused(code, self.create, [step], PLAIN_EDGES)
        self.refused("AGENT_TEMP_ID_DUPLICATE", self.create, PLAIN_STEPS * 2, PLAIN_EDGES)
        self.refused("AGENT_NAME_BLANK", self.create, PLAIN_STEPS, PLAIN_EDGES, name=" ")
        from items import agents

        self.refused("AGENT_NODES_EMPTY", agents.create, self.storage, "CU1",
                     {"name": "A", "entryPoint": "a", "edges": "{}", "nodes": []}, author_id="CU1")

    def test_a_step_naming_an_instruction_the_account_lacks_is_refused(self):
        config = '{"output_key":"generated_response","instruction_id":"INS-1","input_template":"{original_query}"}'
        steps = [{**PLAIN_STEPS[0], "nodeType": "GENERATION", "config": config}]
        self.refused("AGENT_NODE_INSTRUCTION_NOT_FOUND", self.create, steps, PLAIN_EDGES)
        self.storage.put_item("CU1", "Instructions", {"instructionKey": f"INS-1#{1:010d}", "instructionId": "INS-1",
                                                      "version": 1, "name": "Writer", "instructions": "Write."})
        agent = self.create(steps, PLAIN_EDGES)
        self.assertEqual(agent["nodes"][0]["instructionName"], "Writer")
        pinned = config.replace('"INS-1"', '"INS-1","instruction_version":2')
        self.refused("AGENT_NODE_INSTRUCTION_VERSION_NOT_FOUND", self.create,
                     [{**steps[0], "config": pinned}], PLAIN_EDGES)

    def test_a_step_listing_an_unknown_helper_is_refused(self):
        config = '{"output_key":"generated_response","input_template":"{original_query}","helperIds":["HLP_NONE"]}'
        self.refused("AGENT_NODE_HELPER_UNKNOWN", self.create, [{**PLAIN_STEPS[0], "config": config}], PLAIN_EDGES)
        built_in = config.replace("HLP_NONE", "HLP_GENERAL")
        self.assertEqual(self.create([{**PLAIN_STEPS[0], "config": built_in}], PLAIN_EDGES)["nodes"][0]["config"], built_in)


class CategoryTest(AgentsCase):
    def test_an_agent_created_with_a_coding_step_and_category_conversation_is_stored_as_code(self):
        agent = self.create(CODE_STEPS, CODE_EDGES, "CONVERSATION")
        self.assertEqual(agent["category"], "CODE")
        self.assertEqual(self.row(agent["graphId"])["category"], "CODE")
        self.assertEqual(json.loads(self.versions(agent["graphId"])[0]["snapshot"])["category"], "CODE")

    def test_an_unknown_category_is_refused_even_with_a_coding_step_and_the_allowed_list_names_code(self):
        agent = self.create(CODE_STEPS, CODE_EDGES)
        refusal = self.refused("AGENT_CATEGORY_INVALID", self.update, agent["graphId"], {"category": "CODING"})
        self.assertEqual(refusal.params, {"allowed": "CONVERSATION|CODE|MEMORY|TITLE_CREATOR|INSTRUCTIONS"})

    def test_an_agent_created_without_a_coding_step_cant_ask_for_code_and_nothing_is_written(self):
        self.refused("AGENT_CATEGORY_CODE_NEEDS_CODING_STEP", self.create, PLAIN_STEPS, PLAIN_EDGES, "CODE")
        self.assertEqual(self.storage.query("CU1", "CustomerGraphs"), [])

    def test_an_update_that_adds_a_coding_step_moves_the_agent_to_code(self):
        agent = self.create(PLAIN_STEPS, PLAIN_EDGES, "MEMORY")
        answer = agent["nodes"][0]["nodeId"]
        updated = self.update(agent["graphId"], {
            "addNodes": [{"tempId": "code", "nodeType": "CODING_AGENT", "name": "Code", "config": CODING}],
            "entryPoint": "code",
            "edges": json.dumps({"edges": [{"from": "code", "to": answer}, {"from": answer, "to": "__end__"}]})})
        self.assertEqual((updated["category"], self.row(agent["graphId"])["category"]), ("CODE", "CODE"))

    def test_an_update_that_asks_for_another_category_keeps_a_code_agent_code(self):
        agent = self.create(CODE_STEPS, CODE_EDGES)
        self.assertEqual(self.update(agent["graphId"], {"category": "TITLE_CREATOR"})["category"], "CODE")
        self.assertEqual(self.row(agent["graphId"])["category"], "CODE")

    def remove_coding_step(self, agent, category):
        code = next(n["nodeId"] for n in agent["nodes"] if n["nodeType"] == "CODING_AGENT")
        answer = next(n["nodeId"] for n in agent["nodes"] if n["nodeType"] == "RESPONSE_GENERATOR")
        return self.update(agent["graphId"], {
            "removeNodeIds": [code], "entryPoint": answer,
            "edges": json.dumps({"edges": [{"from": answer, "to": "__end__"}]}),
            "nodes": [{"nodeId": answer, "config": PLAIN}], **({"category": category} if category else {})})

    def test_removing_the_last_coding_step_moves_the_agent_to_conversation_or_the_category_asked(self):
        first = self.create(CODE_STEPS, CODE_EDGES)
        self.assertEqual(self.remove_coding_step(first, None)["category"], "CONVERSATION")
        second = self.create(CODE_STEPS, CODE_EDGES)
        self.assertEqual(self.remove_coding_step(second, "INSTRUCTIONS")["category"], "INSTRUCTIONS")
        third = self.create(CODE_STEPS, CODE_EDGES)
        self.assertEqual(self.remove_coding_step(third, "CODE")["category"], "CONVERSATION")

    def test_an_agent_without_a_coding_step_cant_be_updated_to_code(self):
        agent = self.create(PLAIN_STEPS, PLAIN_EDGES)
        self.refused("AGENT_CATEGORY_CODE_NEEDS_CODING_STEP", self.update, agent["graphId"], {"category": "CODE"})
        self.assertEqual(self.row(agent["graphId"])["category"], "CONVERSATION")

    def test_a_committed_version_with_a_coding_step_is_code_and_one_without_falls_back(self):
        from items import agents, versions

        agent = self.create(PLAIN_STEPS, PLAIN_EDGES)
        answer = agent["nodes"][0]["nodeId"]
        with_code = {"name": "Agent", "category": "CONVERSATION", "maxIterations": 5, "entryPoint": "new-1",
                     "edges": json.dumps({"edges": [{"from": "new-1", "to": answer}, {"from": answer, "to": "__end__"}]}),
                     "nodes": [{"nodeId": "new-1", "nodeType": "CODING_AGENT", "name": "Code", "config": CODING},
                               {"nodeId": answer, "nodeType": "RESPONSE_GENERATOR", "name": "Answer", "config": ANSWER}]}
        saved = versions.save_draft(self.storage, "CU1", "agents", agent["graphId"],
                                    {"baseVersion": 1, "rev": None, "snapshot": with_code})
        versions.commit_draft(self.storage, "CU1", "agents", agent["graphId"], {"rev": saved["draft"]["rev"]})
        self.assertEqual(agents.get_agent(self.storage, "CU1", agent["graphId"])["category"], "CODE")
        back = {**with_code, "category": "CODE", "entryPoint": answer,
                "edges": json.dumps({"edges": [{"from": answer, "to": "__end__"}]}),
                "nodes": [{"nodeId": answer, "nodeType": "RESPONSE_GENERATOR", "name": "Answer", "config": PLAIN}]}
        draft = versions.save_draft(self.storage, "CU1", "agents", agent["graphId"],
                                    {"baseVersion": 2, "rev": None, "snapshot": back})
        versions.commit_draft(self.storage, "CU1", "agents", agent["graphId"], {"rev": draft["draft"]["rev"]})
        self.assertEqual(agents.get_agent(self.storage, "CU1", agent["graphId"])["category"], "CONVERSATION")
        self.assertEqual([v["reason"] for v in self.versions(agent["graphId"])], ["CREATED", "COMMITTED", "COMMITTED"])

    def test_a_code_agent_reads_no_request_variables_only_the_chats(self):
        from items import agents

        self.assertEqual([agents.reads_request_variables(c) for c in ("CODE", "CONVERSATION", "MEMORY", None)],
                         [False, False, True, False])


class UpdateTest(AgentsCase):
    def test_adding_steps_in_an_update_keeps_a_route_label_and_a_condition_key_that_equal_a_temp_id(self):
        agent = self.create(
            [{"tempId": "a", "nodeType": "QUERY_ANALYZER", "name": "Classify", "config": '{"output_key":"billing"}'},
             {"tempId": "b", "nodeType": "RESPONSE_GENERATOR", "name": "Other",
              "config": '{"output_key":"generated_response","input_template":"{billing}"}'}],
            '{"edges":[{"from":"a","to":"b"},{"from":"b","to":"__end__"}]}')
        classify, other = (n["nodeId"] for n in agent["nodes"])
        updated = self.update(agent["graphId"], {
            "edges": json.dumps({"edges": [{"from": "billing", "to": "__end__"}, {"from": other, "to": "__end__"}],
                                 "conditional_edges": [{"from": classify, "condition_key": "billing",
                                                        "condition_type": "value",
                                                        "routes": {"billing": "billing", "__default__": other}}]}),
            "layout": json.dumps({"positions": {classify: {"x": 0, "y": 0}, "billing": {"x": 1, "y": 1}}}),
            "addNodes": [{"tempId": "billing", "nodeType": "RESPONSE_GENERATOR", "name": "Billing",
                          "config": '{"output_key":"generated_response","input_template":"{billing}"}'}]})
        billing = next(n["nodeId"] for n in updated["nodes"] if n["name"] == "Billing")
        self.assertTrue(billing.startswith("NOD"))
        route = json.loads(updated["edges"])["conditional_edges"][0]
        self.assertEqual((route["from"], route["condition_key"]), (classify, "billing"))
        self.assertEqual(route["routes"], {"billing": billing, "__default__": other})
        self.assertEqual(set(json.loads(updated["layout"])["positions"]), {classify, billing})

    def test_an_update_changes_the_name_for_the_persons_message_only_when_asked(self):
        from items import agents

        source = self.system_agent("GRP-OWN", "Mine", input_name="User question")
        self.storage.put_item("CU1", "CustomerGraphs", source)
        self.storage.delete_item("System", "CustomerGraphs", {"graphId": "GRP-OWN"})
        stored = []
        for body in ({"name": "Still mine"}, {"inputName": "  The\n  request "}, {"inputName": "   "}):
            self.update("GRP-OWN", body)
            stored.append(self.row("GRP-OWN").get("inputName"))
        self.assertEqual(stored, ["User question", "The request", None])
        self.assertIsNone(agents.get_agent(self.storage, "CU1", "GRP-OWN")["inputName"])
        self.assertEqual([v["version"] for v in self.versions("GRP-OWN")], [3, 4, 5, 6])
        self.assertEqual(self.versions("GRP-OWN")[0]["reason"], "BASELINE")

    def test_the_proxys_partial_update_refusals(self):
        agent = self.create(PLAIN_STEPS, PLAIN_EDGES)
        step = agent["nodes"][0]["nodeId"]
        graph_id = agent["graphId"]
        self.refused("AGENT_REMOVE_NODE_NOT_IN_GRAPH", self.update, graph_id, {"removeNodeIds": ["nope"]})
        self.refused("AGENT_ADD_NODE_TEMP_ID_TAKEN", self.update, graph_id,
                     {"addNodes": [{"tempId": step, "nodeType": "GENERATION", "name": "Dup"}]})
        self.refused("AGENT_NODE_REMOVED_AND_PATCHED", self.update, graph_id,
                     {"removeNodeIds": [step], "nodes": [{"nodeId": step, "name": "x"}]})
        self.refused("AGENT_NODE_NOT_IN_GRAPH", self.update, graph_id, {"nodes": [{"nodeId": "nope", "name": "x"}]})
        self.refused("AGENT_GRAPH_NOT_FOUND", self.update, "GRP-NONE", {"name": "x"})
        self.assertEqual(len(self.versions(graph_id)), 1)

    def test_a_patch_renames_a_step_and_keeps_its_id(self):
        agent = self.create(PLAIN_STEPS, PLAIN_EDGES)
        step = agent["nodes"][0]["nodeId"]
        updated = self.update(agent["graphId"], {"nodes": [{"nodeId": step, "name": "Reply"}], "maxIterations": 7})
        self.assertEqual((updated["nodes"][0]["nodeId"], updated["nodes"][0]["name"]), (step, "Reply"))
        self.assertEqual((updated["maxIterations"], updated["version"]), (7, 2))

    def test_non_admin_put_on_a_system_agent_is_forbidden_and_writes_nothing(self):
        self.system_agent("GRP-SYS", "Agent")
        refusal = self.refused("AGENT_SYSTEM_READ_ONLY", self.update, "GRP-SYS", {"name": "Hijack"})
        self.assertEqual((refusal.status, refusal.params), (403, {"graphId": "GRP-SYS"}))
        self.assertEqual(self.storage.query("CU1", "EntityVersions"), [])

    def test_customer_update_keeps_the_stored_category_when_the_request_omits_it(self):
        row = self.system_agent("GRP-OWN", "Mine", category="MEMORY")
        self.storage.put_item("CU1", "CustomerGraphs", row)
        self.update("GRP-OWN", {"name": "Still mine"})
        self.assertEqual((self.row("GRP-OWN")["category"], self.row("GRP-OWN")["name"]), ("MEMORY", "Still mine"))

    def test_an_invalid_category_on_update_is_rejected_before_any_write(self):
        self.storage.put_item("CU1", "CustomerGraphs", self.system_agent("GRP-OWN", "Mine"))
        self.refused("AGENT_CATEGORY_INVALID", self.update, "GRP-OWN", {"category": "BOGUS"})
        self.assertEqual(self.storage.query("CU1", "EntityVersions"), [])

    def test_the_only_agent_must_stay_default(self):
        agent = self.create(PLAIN_STEPS, PLAIN_EDGES, isDefault=True)
        issues = self.invalid(self.update, agent["graphId"], {"isDefault": False})
        self.assertEqual([i["code"] for i in issues], ["AGENT_ONLY_GRAPH_MUST_STAY_DEFAULT"])


class ForkTest(AgentsCase):
    def test_fork_is_named_name_version_forked_and_inherits_the_stored_category(self):
        from items import agents

        self.system_agent("GRP-TC", "TitleCreatorDefaultAgent", version=7, category="TITLE_CREATOR")
        self.storage.put_item("CU1", "CustomerAgentUsage", {"graphId": "GRP-TC", "usageCount": 42})
        fork = agents.fork_agent(self.storage, "CU1", "GRP-TC", author_id="CU1")
        self.assertEqual((fork["name"], fork["category"]), ("TitleCreatorDefaultAgent-7-forked", "TITLE_CREATOR"))
        self.assertEqual((fork["usageCount"], fork["lastUsedAt"], fork["isSystem"], fork["isDefault"]),
                         (0, None, False, False))
        [version] = self.versions(fork["graphId"])
        self.assertEqual((version["version"], version["reason"]), (1, "FORKED"))
        self.assertEqual(version["details"], {"forkedFrom": "GRP-TC", "forkedFromVersion": "7"})
        self.assertNotEqual(fork["nodes"][0]["nodeId"], "NODSYS")

    def test_a_fork_keeps_the_system_agents_name_for_the_persons_message(self):
        from items import agents

        self.system_agent("GRP-NAMED", "Claim comparison", input_name="User question")
        self.assertEqual(agents.fork_agent(self.storage, "CU1", "GRP-NAMED", author_id="CU1")["inputName"], "User question")

    def test_fork_of_the_system_default_graph_stays_default(self):
        from items import agents

        self.system_agent("GRP-DEF", "Agent", is_default=True, category="CONVERSATION")
        self.assertTrue(agents.fork_agent(self.storage, "CU1", "GRP-DEF", author_id="CU1")["isDefault"])

    def test_only_system_agents_are_forkable_own_and_unknown_graphs_read_as_not_found(self):
        from items import agents

        own = self.create(PLAIN_STEPS, PLAIN_EDGES)
        for graph_id in (own["graphId"], "GRP-GONE"):
            self.refused("AGENT_GRAPH_NOT_FOUND", agents.fork_agent, self.storage, "CU1", graph_id, author_id="CU1")

    def test_a_fork_of_a_code_agent_is_code(self):
        from items import agents

        fork = agents.fork_agent(self.storage, "local", "bundled:claude-code", author_id="local")
        self.assertEqual((fork["category"], fork["name"]), ("CODE", "Claude Code-1-forked"))
        self.assertEqual(self.row(fork["graphId"], "local")["category"], "CODE")


class UsageTest(AgentsCase):
    def test_an_agent_carries_the_requesting_partitions_usage(self):
        from items import agents

        self.system_agent("GRP-USED", "Used")
        agents.record_use(self.storage, "CU1", "GRP-USED", "2026-11-29T10:00:00Z")
        used = agents.get_agent(self.storage, "CU1", "GRP-USED")
        other = agents.get_agent(self.storage, "CU2", "GRP-USED")
        self.assertEqual((used["usageCount"], used["lastUsedAt"]), (1, "2026-11-29T10:00:00Z"))
        self.assertEqual((other["usageCount"], other["lastUsedAt"]), (0, None))
        listed = next(a for a in agents.listing(self.storage, "CU1")["agents"] if a["graphId"] == "GRP-USED")
        self.assertEqual(listed["usageCount"], 1)


class OwnToolsTest(AgentsCase):
    def setUp(self):
        super().setUp()
        for name, status, provider, manifest in (
                ("crm_lookup", "active", "http", ""),
                ("notion", "active", "mcp", '[{"name":"search"},{"name":"create-page"}]'),
                ("draft_tool", "draft", "http", ""), ("old_tool", "disabled", "http", "")):
            self.storage.put_item("A", "CustomerTools", {"toolId": name, "name": name, "status": status,
                                                         "provider": provider, "discoveredTools": manifest})

    def config(self, *tools, prompt="Answer."):
        return json.dumps({"output_key": "generated_response", "system_prompt": prompt, "tools": list(tools)},
                          separators=(",", ":"))

    def create_with(self, *tools):
        return self.create([{"tempId": "a", "nodeType": "RESPONSE_GENERATOR", "name": "Agent",
                             "config": self.config(*tools)}], '{"edges":[{"from":"a","to":"__end__"}]}', owner="A")

    def test_the_known_names_are_the_built_ins_and_the_owners_active_tools_mcp_ones_as_connector_tool(self):
        from items import agents

        known = agents.known_tool_names(self.storage, "A")
        self.assertEqual(known - set(agents._builtin_tools()), {"crm_lookup", "notion_search", "notion_create_page"})
        self.assertIn("web_search", known)

    def test_a_step_may_list_a_built_in_an_active_http_tool_and_an_active_mcp_tool(self):
        agent = self.create_with("web_search", "crm_lookup", "notion_create_page")
        self.assertEqual(agent["nodes"][0]["config"], self.config("web_search", "crm_lookup", "notion_create_page"))

    def test_a_name_that_is_not_a_tool_or_a_tool_that_is_not_active_is_refused(self):
        for name in ("nope", "draft_tool", "old_tool", "notion", "notion_delete"):
            issues = self.invalid(self.create_with, "web_search", name)
            self.assertEqual([(i["code"], i["params"]["tool"], i["field"]) for i in issues],
                             [("AGENT_STEP_TOOL_UNKNOWN", name, "tools")], name)

    def test_a_tool_turned_off_since_stays_on_the_step_and_the_agent_stays_editable(self):
        agent = self.create_with("crm_lookup")
        step = agent["nodes"][0]["nodeId"]
        self.storage.update_item("A", "CustomerTools", {"toolId": "crm_lookup"}, {"status": "disabled"})
        self.update(agent["graphId"], {"name": "Renamed"}, owner="A")
        edited = self.update(agent["graphId"], {"nodes": [{"nodeId": step, "config": self.config(
            "crm_lookup", prompt="Answer briefly.")}]}, owner="A")
        self.assertEqual(edited["nodes"][0]["config"], self.config("crm_lookup", prompt="Answer briefly."))
        issues = self.invalid(self.update, agent["graphId"],
                              {"nodes": [{"nodeId": step, "config": self.config("crm_lookup", "nope")}]}, owner="A")
        self.assertEqual([i["params"]["tool"] for i in issues], ["nope"])

    def test_the_agents_check_reports_a_tool_it_cant_bind_as_a_warning(self):
        from items import agents

        agent = self.create_with("crm_lookup")
        self.storage.delete_item("A", "CustomerTools", {"toolId": "crm_lookup"})
        check = agents.validation_of(self.storage, "A", agent["graphId"])
        self.assertEqual((check["valid"], check["issues"]), (True, []))
        self.assertEqual([w["code"] for w in check["warnings"]], ["AGENT_STEP_TOOL_UNKNOWN"])


class DeleteTest(AgentsCase):
    def test_deleting_an_agent_deletes_its_versions_drafts_test_runs_preference_and_leaves_a_tombstone(self):
        from items import agents, versions

        agent = self.create(PLAIN_STEPS, PLAIN_EDGES)
        graph_id = agent["graphId"]
        snapshot = agents.snapshot_of(self.row(graph_id))
        versions.save_draft(self.storage, "CU1", "agents", graph_id, {"baseVersion": 1, "rev": None,
                                                                      "snapshot": {**snapshot, "name": "Draft"}})
        agents.save_test_run(self.storage, "CU1", {"run": {"id": "2026-12-01T00:00:00Z#run_1", "graphId": graph_id},
                                                   "response": "Hi", "activity": []})
        self.storage.put_item("CU1", "CodingPreferences", {"scope": f"agent#{graph_id}"})
        agents.delete_agent(self.storage, "CU1", graph_id)
        self.assertIsNone(self.row(graph_id))
        self.assertEqual(self.storage.query("CU1", "EntityVersions"), [])
        self.assertEqual(agents.test_runs(self.storage, "CU1", graph_id), {"runs": []})
        self.assertIsNone(self.storage.get_item("CU1", "CodingPreferences", {"scope": f"agent#{graph_id}"}))
        self.assertIsNotNone(self.storage.get_item("CU1", "ItemTombstones", {"tombstoneKey": f"CustomerGraphs#{graph_id}"}))

    def test_a_system_agent_and_another_partitions_agent_read_as_not_found(self):
        from items import agents

        mine = self.create(PLAIN_STEPS, PLAIN_EDGES)
        self.refused("AGENT_GRAPH_NOT_FOUND", agents.delete_agent, self.storage, "CU2", mine["graphId"])
        self.refused("AGENT_GRAPH_NOT_FOUND", agents.delete_agent, self.storage, "CU1", "bundled:codex")


class TestRunsTest(AgentsCase):
    def test_saved_runs_list_newest_first_and_read_and_delete_one_or_all(self):
        from items import agents

        for stamp in ("2026-12-01T00:00:00Z#run_a", "2026-12-02T00:00:00Z#run_b"):
            agents.save_test_run(self.storage, "CU1", {"run": {"id": stamp, "graphId": "GRP-1", "status": "done"},
                                                       "response": stamp, "activity": []})
        self.assertEqual([r["id"] for r in agents.test_runs(self.storage, "CU1", "GRP-1")["runs"]],
                         ["2026-12-02T00:00:00Z#run_b", "2026-12-01T00:00:00Z#run_a"])
        self.assertEqual(agents.test_run(self.storage, "CU1", "GRP-1", "2026-12-01T00:00:00Z#run_a")["response"],
                         "2026-12-01T00:00:00Z#run_a")
        self.refused("AGENT_TEST_RUN_NOT_FOUND", agents.test_run, self.storage, "CU2", "GRP-1",
                     "2026-12-01T00:00:00Z#run_a")
        self.refused("AGENT_TEST_RUN_NOT_FOUND", agents.test_run, self.storage, "CU1", "GRP-1", "not-a-run")
        self.refused("MISSING_PARAMETER", agents.test_runs, self.storage, "CU1", "bad id!")
        agents.delete_test_run(self.storage, "CU1", "GRP-1", "2026-12-01T00:00:00Z#run_a")
        self.assertEqual(agents.delete_all_test_runs(self.storage, "CU1", "GRP-1"), {"deleted": 1})

    def test_a_try_it_run_runs_the_draft_when_there_is_one_and_records_which_version_it_ran(self):
        from items import agents, versions

        agent = self.create(PLAIN_STEPS, PLAIN_EDGES)
        graph_id = agent["graphId"]
        self.assertEqual(agents.test_run_version(self.storage, "CU1", graph_id), (1, False))
        self.assertIsNone(agents.draft_to_run(self.storage, "CU1", graph_id))
        snapshot = {**agents.snapshot_of(self.row(graph_id)), "name": "Draft", "maxIterations": 3}
        snapshot["nodes"] = [{**n, "config": '{"input_template":"DRAFT {original_query}","output_key":"generated_response"}'}
                             for n in snapshot["nodes"]]
        versions.save_draft(self.storage, "CU1", "agents", graph_id, {"baseVersion": 1, "rev": None, "snapshot": snapshot})
        self.assertEqual(agents.test_run_version(self.storage, "CU1", graph_id), (1, True))
        run = agents.draft_to_run(self.storage, "CU1", graph_id)
        self.assertEqual((run["graph"]["graphId"], run["graph"]["customerId"], run["graph"]["name"],
                          run["graph"]["maxIterations"], run["graph"]["nodeIds"]),
                         (graph_id, "CU1", "Draft", 3, [snapshot["nodes"][0]["nodeId"]]))
        self.assertEqual(run["nodes"][0]["config"], snapshot["nodes"][0]["config"])
        self.assertEqual(agents.test_run_version(self.storage, "CU2", graph_id), (1, False))
        self.assertIsNone(agents.draft_to_run(self.storage, "CU2", graph_id))
        self.storage.put_item("CU1", "EntityVersions", {"versionKey": versions.draft_key("agents", graph_id),
                                                        "baseVersion": 1, "snapshot": '{"name": "broken"}'})
        self.assertIsNone(agents.draft_to_run(self.storage, "CU1", graph_id))

    def test_a_try_it_body_names_the_agent_and_drops_the_conversation(self):
        from items import agents

        body = agents.test_run_body(self.storage, "local", "bundled:codex",
                                    {"prompt": {"prompt": "Hi"}, "conversationId": "c1", "aiConfig": {"aiVendor": "OPENAI"}})
        self.assertEqual((body["agentId"], body["testRun"], "conversationId" in body), ("bundled:codex", True, False))
        self.refused("AGENT_GRAPH_NOT_FOUND", agents.test_run_body, self.storage, "local", "GRP-NONE", {})


class RequestAgentsTest(AgentsCase):
    def test_every_default_action_is_listed_running_on_the_built_in_prompts(self):
        from items import agents

        entries = agents.request_agents(self.storage, "local")["entries"]
        self.assertEqual([e["requestType"] for e in entries],
                         ["INSTRUCTION_PERSONA", "CONVERSATION_TITLE", "NOTE_TITLE", "MEMORY_EXTRACTION", "CONTEXT_SNAPSHOT"])
        self.assertEqual(entries[1], {"requestType": "CONVERSATION_TITLE", "displayName": "Conversation Title Generation",
                                      "templateVariables": ["{{content}}"], "entry": None, "platformAgentName": None,
                                      "platformGraphId": None})


class RemapTest(unittest.TestCase):
    def test_only_where_an_agent_names_a_step(self):
        from items import agents

        ids = {"a": "NODA", "b": "NODB"}
        self.assertEqual(agents.remap_config("PARALLEL", '{"branches":[["a"],["b","x"]],"join":"a"}', ids),
                         '{"branches":[["NODA"],["NODB","x"]],"join":"a"}')
        self.assertEqual(agents.remap_config("APPROVAL", '{"show":"a","send_back":"b","label":"a"}', ids),
                         '{"show":"NODA","send_back":"NODB","label":"a"}')
        self.assertEqual(agents.remap_config("GENERATION", '{"output_key":"a"}', ids), '{"output_key":"a"}')
        self.assertEqual(agents.remap_edges("not json", ids), "not json")
        self.assertEqual(agents.remap_layout('{"positions":{"x":1}}', ids), '{"positions":{"x":1}}')

    def test_seeded_ids_match_the_proxys(self):
        from items import agents

        self.assertRegex(agents.seeded_id("GRP", "agent-template", "claim-comparison.agent.yaml"), r"^GRP[0-9A-F]{12}$")


if __name__ == "__main__":
    unittest.main()
