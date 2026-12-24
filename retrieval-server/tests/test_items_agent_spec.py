"""Agent specs (AgentSpecServiceTest with AgentSpecFixture, AgentSpecRoutesTest):
export -> import -> export is stable, YAML and JSON make the same agent, an
invalid spec writes nothing and reports every issue on its line, and import
reuses or creates helpers and instructions. The real spec, agent and helper
modules over an in-memory store that counts every write."""
import json
import re
import textwrap
import unittest

from tests.items_support import MemoryStorage


def ti(text: str) -> str:
    """Kotlin's trimIndent."""
    return textwrap.dedent(text).strip("\n")


FIXTURE = ti("""
    specVersion: 1
    name: Vendor check
    category: conversation
    maxRounds: 12
    steps:
      - id: memory
        type: MEMORY
        name: Memory
        config:
          max_memories: 20
      - id: per_vendor
        type: FOR_EACH
        name: Per vendor
        items:
          - { vendor: openai, model: gpt-5.4-nano }
          - { vendor: xai, model: grok-4.3 }
        saves: answers
        steps:
          - id: answer
            type: GENERATION
            name: Answer
            config:
              instruction_id: careful
              output_key: answer
              input_template: "{original_query}"
              tools: [web_search]
      - id: agent
        type: RESPONSE_GENERATOR
        name: Agent
        config:
          output_key: generated_response
          input_template: |-
            Question: {original_query}
            Answers: {answers}
          harness_prompt: |
            Search before answering.
            Cite every source.
          tools: [web_search, spawn_agent]
          helperIds: [reviewer, fact-checker]
    routes:
      - { from: START, to: memory }
      - { from: memory, to: per_vendor }
      - { from: per_vendor, to: agent }
      - { from: agent, to: END }
    helpers:
      - id: fact-checker
        name: Fact checker
        whenToUse: Use after drafting an answer with facts.
        model: xai/grok-4.3
        tools: [web_search]
        maxRounds: 6
    instructions:
      - id: careful
        name: Careful answers
        version: 1
        text: |-
          Answer carefully.
          Say when you are unsure.
""")

ROUTED = ti("""
    specVersion: 1
    name: Judge
    steps:
      - id: judge
        type: QUERY_ANALYZER
        name: Judge
        config: { output_key: verdict, input_template: "{original_query}" }
      - id: check_verdict
        type: ROUTE
        name: Check the verdict
        config:
          paths:
            - { id: approved, key: verdict, op: is, value: approved }
            - { id: path_2, key: verdict, op: is_empty }
      - id: agent
        type: RESPONSE_GENERATOR
        name: Agent
        config: { output_key: generated_response, input_template: "{original_query} {verdict}" }
      - id: fallback
        type: RESPONSE_GENERATOR
        name: Fallback
        config: { output_key: generated_response, input_template: "{original_query}" }
    routes:
      - { from: START, to: judge }
      - { from: judge, to: check_verdict }
      - { from: check_verdict, type: rules, approved: agent, path_2: fallback, __default__: fallback }
      - { from: agent, to: END }
      - { from: fallback, to: END }
""")

CODER = ti("""
    specVersion: 1
    name: Fix it
    category: conversation
    steps:
      - id: plan
        type: QUERY_ANALYZER
        name: Plan
        config:
          output_key: plan
          input_template: "{original_query}"
      - id: code
        type: CODING_AGENT
        name: Code
        config:
          agent: claude-code
          model: opus
          workspace: genai-proxy-service
          input_template: "Do this: {plan}"
          max_level: edit
          time_limit_minutes: 45
          output_key: fix_summary
      - id: answer
        type: RESPONSE_GENERATOR
        name: Answer
        config:
          output_key: generated_response
          input_template: "{fix_summary}"
    routes:
      - { from: START, to: plan }
      - { from: plan, to: code }
      - { from: code, to: answer }
      - { from: answer, to: END }
""")

APPROVING = ti("""
    specVersion: 1
    name: Email draft
    category: conversation
    steps:
      - id: draft
        type: RESPONSE_GENERATOR
        name: Draft
        config:
          output_key: generated_response
          input_template: "{original_query}"
      - id: approval
        type: APPROVAL
        name: Approval
        config:
          show: draft
          question: Send this email?
          send_back: draft
          max_rounds: 3
      - id: decline
        type: QUERY_ANALYZER
        name: Decline
        config:
          output_key: declined
          input_template: "Say it wasn't sent: {approval.note}"
    routes:
      - { from: START, to: draft }
      - { from: draft, to: approval }
      - { from: approval, type: approval, approved: END, changes: draft, not_approved: decline }
      - { from: decline, to: END }
""")


class CountingStorage(MemoryStorage):
    """Counts every write, so a test can check that nothing was written."""

    def __init__(self):
        super().__init__()
        self.writes = 0

    def put_item(self, account_id, table, item):
        self.writes += 1
        super().put_item(account_id, table, item)

    def update_item(self, account_id, table, key, changes):
        self.writes += 1
        return super().update_item(account_id, table, key, changes)

    def delete_item(self, account_id, table, key):
        self.writes += 1
        super().delete_item(account_id, table, key)


class SpecCase(unittest.TestCase):
    def setUp(self):
        import reference

        self.storage = CountingStorage()
        reference.seed(self.storage)
        self.storage.writes = 0

    # -- the fixture's helpers ------------------------------------------------------

    def imp(self, owner, text, fmt=None):
        from items import agent_spec

        return agent_spec.import_spec(self.storage, owner, text, fmt, author_id=owner)

    def export(self, owner, graph_id):
        from items import agent_spec

        return agent_spec.export_spec(self.storage, owner, graph_id)

    def export_yaml(self, owner, graph_id):
        from items import agent_spec

        return agent_spec.render(self.export(owner, graph_id), "yaml")

    def validate(self, owner, text, fmt=None, step_ids=None):
        from items import agent_spec

        return agent_spec.validate(self.storage, owner, text, fmt, step_ids)

    def invalid(self, owner, text, fmt=None):
        from items import agent_validation

        with self.assertRaises(agent_validation.Invalid) as caught:
            self.imp(owner, text, fmt)
        return caught.exception.issues

    def create_agent(self, owner, request):
        from items import agents

        return agents.create_graph_agent(self.storage, owner, {"layout": None, "inputName": None, "isDefault": False,
                                                               "category": None, **request}, author_id=owner)

    def get_agent(self, owner, graph_id):
        from items import agents

        return agents.get_agent(self.storage, owner, graph_id)

    def add_helper(self, owner, **fields):
        from items import helpers

        self.storage.put_item(owner, "CustomerHelpers", helpers.row_of(helpers.helper(**fields)))

    def helper_rows(self, owner):
        return self.storage.query(owner, "CustomerHelpers")

    def add_instruction(self, owner, instruction_id, name, text, version=1):
        self.storage.put_item(owner, "Instructions", {
            "instructionKey": f"{instruction_id}#{version:010d}", "instructionId": instruction_id, "creator": owner,
            "name": name, "instructions": text, "version": version})

    def instruction_rows(self, owner):
        return self.storage.query(owner, "Instructions")

    @staticmethod
    def config(node) -> dict:
        return json.loads(node["config"])

    @staticmethod
    def single(items, keep):
        found = [i for i in items if keep(i)]
        assert len(found) == 1, found
        return found[0]


class ExportImportTest(SpecCase):
    def test_export_import_and_export_again_give_the_same_spec(self):
        first = self.imp("A", FIXTURE)["agent"]
        exported = self.export_yaml("A", first["graphId"])
        second = self.imp("A", exported, "yaml")
        self.assertEqual(exported, self.export_yaml("A", second["agent"]["graphId"]))
        self.assertEqual(["Fact checker"], second["helpersReused"])
        self.assertEqual(["Careful answers"], second["instructionsReused"])
        self.assertEqual([], second["helpersCreated"] + second["instructionsCreated"])

    def test_the_persons_message_keeps_the_agents_name_on_one_line_of_at_most_40(self):
        named = FIXTURE.replace("maxRounds: 12\n", 'maxRounds: 12\ninputName: "  User\n question  "\n')
        first = self.imp("A", named)["agent"]
        self.assertEqual("User question", first["inputName"])
        exported = self.export_yaml("A", first["graphId"])
        self.assertIn("maxRounds: 12\ninputName: User question\nsteps:", exported)
        self.assertEqual("User question", self.imp("A", exported, "yaml")["agent"]["inputName"])

        long = self.imp("A", FIXTURE.replace("maxRounds: 12\n", f"maxRounds: 12\ninputName: {'x' * 60}\n"))["agent"]
        self.assertEqual("x" * 40, long["inputName"])

        unnamed = self.imp("A", FIXTURE)["agent"]
        self.assertIsNone(unnamed["inputName"])
        self.assertNotIn("inputName", self.export_yaml("A", unnamed["graphId"]))

    def test_the_code_views_spec_carries_the_editors_input_name_and_applying_it_gives_it_back(self):
        from items import agent_spec

        first = self.imp("A", FIXTURE)["agent"]
        graph = {"name": first["name"], "category": None, "maxIterations": first["maxIterations"], "inputName": "Request",
                 "entryPoint": first["entryPoint"], "edges": first["edges"], "layout": None,
                 "nodes": [{k: n[k] for k in ("nodeId", "nodeType", "name", "config")} for n in first["nodes"]]}
        spec, step_ids = agent_spec.spec_of(self.storage, "A", graph)
        text = agent_spec.render(spec, "yaml")
        self.assertIn("inputName: Request", text)
        self.assertEqual("Request", self.validate("A", text, "yaml", step_ids)["graph"]["inputName"])

    def test_an_unsaved_draft_is_checked_like_a_saved_agent(self):
        from items import agent_spec

        draft = {
            "name": "Judge draft", "maxIterations": 10, "entryPoint": "new-1",
            "edges": '{"edges":[{"from":"new-1","to":"new-3"},{"from":"new-3","to":"new-4"},{"from":"new-4","to":"__end__"}]}',
            "nodes": [
                {"nodeId": "new-1", "nodeType": "FOR_EACH", "name": "Each vendor",
                 "config": '{"items":[{"vendor":"openai","model":"gpt-5.4-nano"},{"vendor":"xai","model":"grok-4.3"}],'
                           '"steps":["new-2"],"saves":"results","blind":"results_blind"}'},
                {"nodeId": "new-2", "nodeType": "GENERATION", "name": "Answer", "config": '{"output_key":"answer"}'},
                {"nodeId": "new-3", "nodeType": "QUERY_ANALYZER", "name": "Judge", "config": '{"output_key":"verdict"}'},
                {"nodeId": "new-4", "nodeType": "RESPONSE_GENERATOR", "name": "Report",
                 "config": '{"output_key":"generated_response","input_template":"{verdict}"}'},
            ]}
        check = agent_spec.check_request(self.storage, "A", {"graph": draft})
        self.assertTrue(check["valid"], check["issues"])
        judge = [k["key"] for k in check["readableKeys"]["new-3"]]
        self.assertTrue({"results", "results_blind", "results_blind_key"} <= set(judge), judge)
        self.assertIn("verdict", [k["key"] for k in check["readableKeys"]["new-4"]])
        self.assertEqual(0, self.storage.writes)

    def test_the_export_reads_like_the_editor(self):
        agent = self.imp("A", FIXTURE)["agent"]
        spec = self.export("A", agent["graphId"])
        from items import agent_spec

        text = agent_spec.render(spec, "yaml")
        self.assertIsNone(re.search(r"\b(NOD|GRP|HLP|INS-)[A-Z0-9]", text), text)
        self.assertEqual(["memory", "per_vendor", "agent"], [s["id"] for s in spec["steps"]])
        agent_step = spec["steps"][2]
        self.assertEqual(["web_search", "spawn_agent"], agent_step["config"]["tools"])
        self.assertEqual(["reviewer", "fact-checker"], agent_step["config"]["helperIds"])
        self.assertIn("- { from: agent, to: END }", text)
        self.assertIn("  - { vendor: openai, model: gpt-5.4-nano }", text)
        self.assertIn("harness_prompt: |\n        Search before answering.\n        Cite every source.\n", text)
        stored = self.get_agent("A", agent["graphId"])
        tools = self.single(stored["nodes"], lambda n: n["nodeType"] == "TOOL_EXECUTOR")
        self.assertEqual('{"tools":[]}', tools["config"])
        agent_node = self.single(stored["nodes"], lambda n: n["name"] == "Agent")
        self.assertIn(f'"builtin":"{tools["nodeId"]}","caller":"__end__","none":"__end__"', stored["edges"])
        self.assertIn(f'"from":"{tools["nodeId"]}","to":"{agent_node["nodeId"]}"', stored["edges"])

    def test_yaml_and_json_of_the_same_spec_make_the_same_agent(self):
        from items import agent_spec

        as_json = agent_spec.to_json(agent_spec.parse(FIXTURE, "yaml").root)
        from_yaml = self.imp("A", FIXTURE, "yaml")["agent"]
        from_json = self.imp("B", as_json)["agent"]
        self.assertEqual(self.export_yaml("A", from_yaml["graphId"]), self.export_yaml("B", from_json["graphId"]))
        exported = self.export("A", from_yaml["graphId"])
        self.assertTrue(agent_spec.same_json(exported, agent_spec.parse(agent_spec.render(exported, "json"), "json").root))
        self.assertEqual(json.dumps(exported), json.dumps(agent_spec.parse(agent_spec.render(exported, "json"), "json").root))

    def test_an_invalid_spec_writes_nothing_and_every_issue_comes_back_on_its_line(self):
        broken = ti("""
            specVersion: 1
            name: Claim check
            steps:
              - id: extract
                type: GENERATION
                name: Extract
                config:
                  instruction_id: careful
                  output_key: claims
                  helperIds: [nobody]
              - id: report
                type: RESPONSE_GENERATOR
                name: Report
                config: { output_key: generated_response, input_template: "{claims} {verdicts}" }
            routes:
              - { from: START, to: extract }
              - { from: extract, to: report }
              - { from: report, to: END }
              - { from: report, to: nowhere }
            helpers:
              - id: checker
                name: Checker
                whenToUse: Checks claims.
                tools: [spawn_agent]
            instructions:
              - id: careful
                name: Careful answers
                text: Answer carefully.
        """)
        issues = self.invalid("A", broken)
        self.assertEqual(0, self.storage.writes)

        def line_of(part):
            return self.single(issues, lambda i: part in i["message"])["line"]

        self.assertEqual(10, line_of("lists helper 'nobody'"), issues)
        self.assertEqual(19, line_of("goes to 'nowhere'"), issues)
        self.assertEqual(21, line_of("can't use spawn_agent"), issues)
        reads = self.single(issues, lambda i: i["stepId"] == "report" and "verdicts" in i["message"])
        self.assertEqual(14, reads["line"], issues)
        self.assertFalse(any("__s" in i["message"] for i in issues), issues)

        check = self.validate("A", broken)
        self.assertFalse(check["valid"])
        self.assertEqual(issues, check["issues"])

    def test_a_yaml_syntax_error_has_its_line(self):
        check = self.validate("A", "specVersion: 1\nname: x\nsteps:\n  - id: a\n    type: [GENERATION\n")
        self.assertFalse(check["valid"])
        self.assertEqual(6, self.single(check["issues"], lambda i: True)["line"])

    def test_spec_issues_carry_their_code_and_params_in_the_specs_words(self):
        syntax = self.single(self.validate("A", "specVersion: 1\nname: x\nsteps:\n  - id: a\n    type: [GENERATION\n")["issues"],
                             lambda i: True)
        self.assertEqual(("AGENT_SPEC_NOT_YAML", 6), (syntax["code"], syntax["line"]))
        self.assertTrue(syntax["message"].startswith("The spec isn't valid YAML: "), syntax["message"])

        broken = ti("""
            specVersion: 1
            name: Broken
            steps:
              - id: extract
                type: QUERY_ANALYZER
                config: { output_key: claims, input_template: "{original_query}" }
              - id: report
                type: RESPONSE_GENERATOR
                config: { output_key: generated_response, input_template: "{claims} {verdicts}" }
            routes:
              - { from: START, to: extract }
              - { from: extract, to: report }
              - { from: report, to: END }
              - { from: report, to: nowhere }
        """)
        issues = self.validate("A", broken)["issues"]
        route = self.single(issues, lambda i: i["code"] == "AGENT_SPEC_ROUTE_TARGET_UNKNOWN")
        self.assertEqual("Route from 'report' goes to 'nowhere': no step has that id.", route["message"])
        self.assertEqual({"from": "report", "target": "nowhere"}, route["params"])
        self.assertEqual(14, route["line"])
        reads = self.single(issues, lambda i: i["code"] == "AGENT_STEP_READS_UNWRITTEN")
        self.assertEqual("Step 'report' reads 'verdicts', which no step writes.", reads["message"])
        self.assertEqual({"stepId": "report", "key": "verdicts"}, reads["params"])

    def test_a_missing_instruction_is_created_an_identical_helper_reused_a_different_one_renamed(self):
        self.add_helper("A", id="HLPSAME", name="Fact checker", description="Use after drafting an answer with facts.",
                        vendor="xai", model="grok-4.3", tools=["web_search"], maxRounds=6)
        reused = self.imp("A", FIXTURE)
        self.assertEqual(["Fact checker"], reused["helpersReused"])
        self.assertEqual(["Careful answers"], reused["instructionsCreated"])
        self.assertEqual({"A"}, {r["creator"] for r in self.instruction_rows("A")})

        for row in self.helper_rows("A"):
            self.storage.delete_item("A", "CustomerHelpers", {"helperId": row["helperId"]})
        self.add_helper("B", id="HLPOTHER", name="Fact checker", description="Something else entirely.")
        renamed = self.imp("B", FIXTURE)
        self.assertEqual(["Fact checker (2)"], renamed["helpersCreated"])
        agent_step = self.single(renamed["agent"]["nodes"], lambda n: n["name"] == "Agent")
        created = self.single(self.helper_rows("B"), lambda r: r["name"] == "Fact checker (2)")
        self.assertIn(created["helperId"], agent_step["config"])
        self.assertIn("HLP_REVIEWER", agent_step["config"])

    def test_an_instruction_whose_text_matches_an_older_version_stays_pinned_to_it(self):
        self.add_instruction("A", "INS-OLD", "Careful answers", "Answer carefully.\nSay when you are unsure.", 1)
        self.add_instruction("A", "INS-OLD", "Careful answers", "Answer carefully, v2.", 2)
        imported = self.imp("A", FIXTURE)
        self.assertEqual(["Careful answers"], imported["instructionsReused"])
        answer = self.config(self.single(imported["agent"]["nodes"], lambda n: n["name"] == "Answer"))
        self.assertEqual("INS-OLD", answer["instruction_id"])
        self.assertEqual(1, answer["instruction_version"])

    def test_over_size_and_over_step_count_specs_are_rejected(self):
        from items import agent_spec

        big = FIXTURE + "\n# " + "x" * agent_spec.MAX_SPEC_BYTES
        self.assertIn("the most is 256 KB", self.single(self.validate("A", big)["issues"], lambda i: True)["message"])

        steps = "\n".join(f"  - {{ id: s{i}, type: MEMORY }}" for i in range(1, 202))
        many = f"specVersion: 1\nname: Many\nsteps:\n{steps}\nroutes:\n  - {{ from: START, to: s1 }}\n"
        issues = self.validate("A", many)["issues"]
        self.assertTrue(any(i["message"] == "The spec has 201 steps; the most is 200." for i in issues), issues)
        self.invalid("A", many)
        self.assertEqual(0, self.storage.writes)

    def test_import_into_a_second_account_creates_what_it_needs_there(self):
        original = self.imp("A", FIXTURE)["agent"]
        exported = self.export_yaml("A", original["graphId"])
        before = self.storage.writes
        copy = self.imp("B", exported)
        self.assertEqual(["Fact checker"], copy["helpersCreated"])
        self.assertEqual(["Careful answers"], copy["instructionsCreated"])
        self.assertTrue(self.helper_rows("B") and any(r["creator"] == "B" for r in self.instruction_rows("B")))
        self.assertGreater(self.storage.writes, before)
        self.assertEqual(exported, self.export_yaml("B", copy["agent"]["graphId"]))


class ToolLoopTest(SpecCase):
    LOOP_EDGES = ('{"edges":[{"from":"t","to":"a"}],"conditional_edges":[{"from":"a",'
                  '"routes":{"builtin":"t","caller":"__end__","none":"__end__"},"condition_type":"tool_route"}]}')

    def test_a_legacy_tool_loop_exports_as_the_answering_steps_tools_and_imports_as_its_own_list(self):
        from items import agent_spec

        legacy = self.create_agent("A", {"name": "Legacy", "maxIterations": 10, "entryPoint": "a", "edges": self.LOOP_EDGES,
                                         "nodes": [
            {"tempId": "a", "nodeType": "RESPONSE_GENERATOR", "name": "Agent",
             "config": '{"output_key":"generated_response","input_template":"{original_query}"}'},
            {"tempId": "t", "nodeType": "TOOL_EXECUTOR", "name": "Tools",
             "config": '{"tools":["web_search","generate_pdf"],"max_web_searches":3,"similarity_threshold":0.9,"subagents":[]}'},
        ]})
        spec = self.export("A", legacy["graphId"])
        agent_config = self.single(spec["steps"], lambda s: True)["config"]
        self.assertEqual(["web_search", "generate_pdf"], agent_config["tools"])
        self.assertEqual(3, agent_config["maxWebSearches"])
        self.assertEqual(0.9, agent_config["similarityThreshold"])

        imported = self.imp("A", agent_spec.render(spec, "yaml"))["agent"]
        self.assertEqual('{"tools":[]}', self.single(imported["nodes"], lambda n: n["nodeType"] == "TOOL_EXECUTOR")["config"])
        self.assertTrue(agent_spec.same_json(spec, self.export("A", imported["graphId"])))

    def test_a_legacy_tool_loops_result_size_and_hard_search_cap_survive_a_round_trip(self):
        from items import agent_spec

        legacy = self.create_agent("A", {"name": "Legacy limits", "maxIterations": 10, "entryPoint": "a",
                                         "edges": self.LOOP_EDGES, "nodes": [
            {"tempId": "a", "nodeType": "RESPONSE_GENERATOR", "name": "Agent",
             "config": '{"output_key":"generated_response","input_template":"{original_query}"}'},
            {"tempId": "t", "nodeType": "TOOL_EXECUTOR", "name": "Tools",
             "config": '{"tools":["web_search"],"max_tool_result_chars":600,"max_web_searches_hard":4}'},
        ]})
        spec = self.export("A", legacy["graphId"])
        agent_config = self.single(spec["steps"], lambda s: True)["config"]
        self.assertEqual(600, agent_config["maxToolResultChars"])
        self.assertEqual(4, agent_config["maxWebSearchesHard"])

        imported = self.imp("A", agent_spec.render(spec, "yaml"))["agent"]
        step = self.config(self.single(imported["nodes"], lambda n: n["nodeType"] == "RESPONSE_GENERATOR"))
        self.assertEqual(600, step["maxToolResultChars"])
        self.assertEqual(4, step["maxWebSearchesHard"])
        self.assertEqual('{"tools":[]}', self.single(imported["nodes"], lambda n: n["nodeType"] == "TOOL_EXECUTOR")["config"])
        self.assertTrue(agent_spec.same_json(spec, self.export("A", imported["graphId"])))

    def test_a_steps_own_run_settings_survive_a_round_trip(self):
        from items import agent_spec

        settings = ('"max_tokens":20,"max_rounds":3,"max_turn_tokens":50000,"compaction_threshold_tokens":20000,'
                    '"compaction_model":"gpt-5.4-nano","temperature":0.35,"maxToolResultChars":600,"maxWebSearches":2,'
                    '"maxWebSearchesHard":4')
        text = ti("""
            specVersion: 1
            name: Own settings
            steps:
              - id: agent
                type: RESPONSE_GENERATOR
                name: Agent
                config: {"output_key":"generated_response","input_template":"{original_query}","tools":["web_search"],SETTINGS}
            routes:
              - { from: START, to: agent }
              - { from: agent, to: END }
        """).replace("SETTINGS", settings)
        imported = self.imp("A", text)["agent"]
        step = self.config(self.single(imported["nodes"], lambda n: n["nodeType"] == "RESPONSE_GENERATOR"))
        wanted = json.loads("{" + settings + "}")
        self.assertEqual(wanted, {k: v for k, v in step.items() if k in wanted})
        exported = self.export("A", imported["graphId"])
        again = self.imp("A", agent_spec.render(exported, "yaml"), "yaml")["agent"]
        self.assertTrue(agent_spec.same_json(exported, self.export("A", again["graphId"])))

    def test_a_tool_loop_on_a_generation_step_with_no_output_name_is_the_answering_steps(self):
        from items import agent_spec

        self.add_instruction("A", "INS-ANS", "Answers", "Answer well.", 1)
        agent = self.create_agent("A", {
            "name": "Unnamed answer", "maxIterations": 10, "entryPoint": "a",
            "edges": '{"edges":[{"from":"t","to":"a"},{"from":"b","to":"__end__"}],"conditional_edges":[{"from":"a",'
                     '"routes":{"builtin":"t","caller":"__end__","none":"b"},"condition_type":"tool_route"}]}',
            "nodes": [
                {"tempId": "a", "nodeType": "GENERATION", "name": "Agent",
                 "config": '{"instruction_id":"INS-ANS","input_template":"{original_query}"}'},
                {"tempId": "t", "nodeType": "TOOL_EXECUTOR", "name": "Tools", "config": '{"tools":["web_search"]}'},
                {"tempId": "b", "nodeType": "QUERY_ANALYZER", "name": "Check",
                 "config": '{"output_key":"ready","input_template":"Answer: {generated_response}"}'},
            ]})
        spec = self.export("A", agent["graphId"])
        self.assertEqual(["Agent", "Check"], [s["name"] for s in spec["steps"]])
        self.assertEqual(["web_search"], spec["steps"][0]["config"]["tools"])

        imported = self.imp("A", agent_spec.render(spec, "yaml"))["agent"]
        agent_node = self.single(imported["nodes"], lambda n: n["name"] == "Agent")
        self.assertIn(f'"from":"{agent_node["nodeId"]}",', imported["edges"])
        self.assertIn('"caller":"__end__"', imported["edges"])

    def test_a_tools_step_that_isnt_a_plain_loop_stays_a_step(self):
        from items import agent_spec

        agent = self.create_agent("A", {
            "name": "Shared tools", "maxIterations": 10, "entryPoint": "a",
            "edges": '{"edges":[{"from":"t","to":"a"}],"conditional_edges":[{"from":"a",'
                     '"condition_type":"tool_route","routes":{"builtin":"t","caller":"__end__","none":"__end__"}}]}',
            "nodes": [
                {"tempId": "a", "nodeType": "RESPONSE_GENERATOR", "name": "Agent", "config": '{"output_key":"generated_response"}'},
                {"tempId": "t", "nodeType": "TOOL_EXECUTOR", "name": "Tools",
                 "config": '{"tools":["web_search"],"ask_before":["web_search"]}'},
            ]})
        spec = self.export("A", agent["graphId"])
        self.assertEqual(["agent", "tools"], [s["id"] for s in spec["steps"]])
        loop = self.single(spec["routes"], lambda r: r.get("type") is not None)
        self.assertEqual("tool_route", loop["type"])
        self.assertEqual("tools", loop["builtin"])
        self.assertNotIn("route", loop)
        again = self.imp("A", agent_spec.render(spec, "yaml"))["agent"]
        self.assertTrue(agent_spec.same_json(spec, self.export("A", again["graphId"])))
        self.assertNotIn("condition_key", again["edges"])


class RoutesTest(SpecCase):
    def test_a_route_by_value_round_trips_with_its_key_and_targets(self):
        routed = ti("""
            specVersion: 1
            name: Judge
            steps:
              - id: judge
                type: QUERY_ANALYZER
                name: Judge
                config: { output_key: verdict, input_template: "{original_query}" }
              - id: agent
                type: RESPONSE_GENERATOR
                name: Agent
                config: { output_key: generated_response, input_template: "{original_query} {verdict}" }
              - id: fallback
                type: RESPONSE_GENERATOR
                name: Fallback
                config: { output_key: generated_response, input_template: "{original_query}" }
            routes:
              - { from: START, to: judge }
              - { from: judge, route: verdict, approved: agent, fixable: fallback }
              - { from: agent, to: END }
              - { from: fallback, to: END }
        """)
        agent = self.imp("A", routed)["agent"]
        text = self.export_yaml("A", agent["graphId"])
        self.assertIn("  - { from: judge, route: verdict, approved: agent, fixable: fallback }\n", text)
        self.assertNotIn("type: value", text)
        again = self.imp("A", text)["agent"]
        self.assertEqual(text, self.export_yaml("A", again["graphId"]))

    def test_a_route_step_round_trips_with_its_paths_in_its_config_and_a_rules_line_without_a_key(self):
        agent = self.imp("A", ROUTED)["agent"]
        edge = self.single(json.loads(agent["edges"])["conditional_edges"], lambda e: True)
        self.assertEqual("rules", edge["condition_type"])
        self.assertNotIn("condition_key", edge)
        route = self.single(agent["nodes"], lambda n: n["nodeType"] == "ROUTE")
        self.assertEqual({"paths": [{"id": "approved", "key": "verdict", "op": "is", "value": "approved"},
                                    {"id": "path_2", "key": "verdict", "op": "is_empty"}]}, self.config(route))

        text = self.export_yaml("A", agent["graphId"])
        self.assertIn("  - { from: check_the_verdict, type: rules, approved: agent, path_2: fallback, __default__: fallback }\n",
                      text)
        self.assertIn("    config:\n      paths:\n        - { id: approved, key: verdict, op: is, value: approved }\n", text)
        self.assertNotIn("route:", text)
        again = self.imp("A", text)["agent"]
        self.assertEqual(text, self.export_yaml("A", again["graphId"]))

    def test_an_approval_step_round_trips_naming_its_steps_by_spec_id(self):
        agent = self.imp("A", APPROVING)["agent"]
        draft = self.single(agent["nodes"], lambda n: n["name"] == "Draft")
        approval = self.config(self.single(agent["nodes"], lambda n: n["nodeType"] == "APPROVAL"))
        self.assertEqual(draft["nodeId"], approval["show"])
        self.assertEqual(draft["nodeId"], approval["send_back"])
        edge = self.single(json.loads(agent["edges"])["conditional_edges"], lambda e: True)
        self.assertEqual("approval", edge["condition_type"])
        self.assertNotIn("condition_key", edge)
        self.assertEqual(draft["nodeId"], edge["routes"]["changes"])

        text = self.export_yaml("A", agent["graphId"])
        self.assertTrue("show: draft" in text and "send_back: draft" in text, text)
        self.assertIn("  - { from: approval, type: approval, approved: END, changes: draft, not_approved: decline }\n", text)
        again = self.imp("A", text)["agent"]
        self.assertEqual(text, self.export_yaml("A", again["graphId"]))

    def test_an_approval_step_naming_a_step_the_spec_doesnt_have_is_reported(self):
        issues = self.invalid("A", APPROVING.replace("send_back: draft", "send_back: drafts"))
        self.assertTrue(any(i["code"] == "AGENT_SPEC_APPROVAL_STEP_UNKNOWN" for i in issues), issues)

    def test_a_coding_agent_step_round_trips_with_every_setting(self):
        from items import agent_spec

        agent = self.imp("A", CODER)["agent"]
        code = self.single(agent["nodes"], lambda n: n["nodeType"] == "CODING_AGENT")
        self.assertEqual("Code", code["name"])
        self.assertEqual({"agent": "claude-code", "model": "opus", "workspace": "genai-proxy-service",
                          "input_template": "Do this: {plan}", "max_level": "edit", "time_limit_minutes": 45,
                          "output_key": "fix_summary"}, self.config(code))

        text = self.export_yaml("A", agent["graphId"])
        again = self.imp("A", text)["agent"]
        self.assertEqual(text, self.export_yaml("A", again["graphId"]))
        self.assertEqual([(n["nodeType"], n["name"], self.config(n)) for n in agent["nodes"]],
                         [(n["nodeType"], n["name"], self.config(n)) for n in again["nodes"]])
        as_json = agent_spec.render(self.export("A", agent["graphId"]), "json")
        self.assertEqual(text, self.export_yaml("A", self.imp("A", as_json, "json")["agent"]["graphId"]))

    def test_a_coding_agent_steps_bad_settings_are_reported_on_its_line(self):
        issues = self.validate("A", CODER.replace("agent: claude-code", "agent: aider")
                               .replace("time_limit_minutes: 45", "time_limit_minutes: 90"))["issues"]
        self.assertEqual({"CODING_AGENT_UNKNOWN_AGENT", "AGENT_FLOW_SETTING_OUT_OF_RANGE"}, {i["code"] for i in issues}, issues)
        self.assertTrue(all(i["stepId"] == "code" for i in issues), issues)

    def test_a_route_steps_issues_name_it_by_its_name_on_its_route_line(self):
        issue = self.single(self.validate("A", ROUTED.replace(", __default__: fallback }", " }"))["issues"], lambda i: True)
        self.assertEqual("AGENT_ROUTE_OTHERWISE_MISSING", issue["code"])
        self.assertEqual("Route “Check the verdict” needs an Otherwise path.", issue["message"])
        self.assertEqual({"name": "Check the verdict"}, issue["params"])
        self.assertEqual(("check_verdict", 26), (issue["stepId"], issue["line"]))

        self.assertTrue(self.validate("A", ROUTED.replace("type: rules,", "route: verdict, type: rules,"))["valid"])
        unknown = self.validate("A", ROUTED.replace("type: rules,", "type: regex,"))["issues"]
        self.assertEqual(26, self.single(unknown, lambda i: i["code"] == "AGENT_SPEC_ROUTE_TYPE_INVALID")["line"], unknown)
        self.assertFalse(any(i["code"] == "AGENT_CONDITIONAL_EDGE_TYPE_INVALID" for i in unknown), unknown)


class EditorTest(SpecCase):
    def editor_graph(self, agent, **extra):
        return {"name": agent["name"], "category": agent["category"], "maxIterations": agent["maxIterations"],
                "inputName": None, "entryPoint": agent["entryPoint"], "edges": agent["edges"], "layout": None,
                "nodes": [{k: n[k] for k in ("nodeId", "nodeType", "name", "config")} for n in agent["nodes"]], **extra}

    def test_an_editors_unsaved_graph_renders_as_the_saved_agents_spec_with_its_step_ids(self):
        from items import agent_spec

        agent = self.imp("A", FIXTURE)["agent"]
        spec, step_ids = agent_spec.spec_of(self.storage, "A", self.editor_graph(agent))
        self.assertEqual(self.export("A", agent["graphId"]), spec)
        self.assertEqual(self.single(agent["nodes"], lambda n: n["name"] == "Agent")["nodeId"], step_ids["agent"])
        self.assertEqual(self.single(agent["nodes"], lambda n: n["nodeType"] == "TOOL_EXECUTOR")["nodeId"],
                         step_ids["agent#tools"])

        rendered = agent_spec.render_request(self.storage, "A", {"graph": self.editor_graph(agent), "format": "YAML"})
        self.assertEqual(agent_spec.render(spec, "yaml"), rendered["spec"])
        self.assertEqual(step_ids, rendered["stepIds"])

    def test_a_code_edit_comes_back_as_the_editors_graph_keeping_each_steps_node(self):
        from items import agent_spec

        agent = self.imp("A", FIXTURE)["agent"]
        exported = agent_spec.render(self.export("A", agent["graphId"]), "yaml")
        step_ids = {("agent#tools" if n["nodeType"] == "TOOL_EXECUTOR" else agent_spec.slug(n["name"], "_")): n["nodeId"]
                    for n in agent["nodes"]}
        edited = exported.replace("    name: Agent\n", "    name: Main agent\n")
        check = self.validate("A", edited, "yaml", step_ids)
        self.assertTrue(check["valid"], check["issues"])
        graph = check["graph"]
        main = self.single(graph["nodes"], lambda n: n["name"] == "Main agent")
        self.assertEqual(self.single(agent["nodes"], lambda n: n["name"] == "Agent")["nodeId"], main["nodeId"])
        self.assertEqual(self.single(agent["nodes"], lambda n: n["nodeType"] == "TOOL_EXECUTOR")["nodeId"],
                         self.single(graph["nodes"], lambda n: n["nodeType"] == "TOOL_EXECUTOR")["nodeId"])
        self.assertEqual(agent["entryPoint"], graph["entryPoint"])
        checker = self.single(self.helper_rows("A"), lambda r: r["name"] == "Fact checker")
        self.assertTrue("HLP_REVIEWER" in main["config"] and checker["helperId"] in main["config"], main["config"])

        added = edited.replace("routes:\n", "  - id: extra\n    type: MEMORY\n    name: Extra\nroutes:\n") \
            .replace("  - { from: memory, to: per_vendor }", "  - { from: memory, to: extra }\n  - { from: extra, to: per_vendor }")
        with_extra = self.validate("A", added, "yaml", step_ids)
        self.assertTrue(with_extra["valid"], with_extra["issues"])
        self.assertEqual("new-1", self.single(with_extra["graph"]["nodes"], lambda n: n["name"] == "Extra")["nodeId"])

        memory_node = self.single(agent["nodes"], lambda n: n["nodeType"] == "MEMORY")
        instruction = re.search(r"instruction_id: (\S+)", edited).group(1)
        retyped_text = edited.replace(
            "    type: MEMORY\n    name: Memory\n    config:\n      max_memories: 20\n",
            f"    type: GENERATION\n    name: Memory\n    config:\n      instruction_id: {instruction}\n"
            "      output_key: recalled\n      input_template: \"{original_query}\"\n")
        self.assertIn("output_key: recalled", retyped_text)
        retyped = self.validate("A", retyped_text, "yaml", step_ids)
        self.assertTrue(retyped["valid"], retyped["issues"])
        new_node = self.single(retyped["graph"]["nodes"],
                               lambda n: n["nodeType"] == "GENERATION" and n["nodeId"].startswith("new-"))
        self.assertFalse(any(n["nodeId"] == memory_node["nodeId"] for n in retyped["graph"]["nodes"]))
        self.assertIn(f'"{new_node["nodeId"]}"', retyped["graph"]["edges"])
        self.assertEqual(main["nodeId"], self.single(retyped["graph"]["nodes"], lambda n: n["name"] == "Main agent")["nodeId"])

    def test_a_route_label_or_a_value_spelled_like_a_steps_internal_id_stays_as_written(self):
        spec = ti("""
            specVersion: 1
            name: Judge
            steps:
              - id: judge
                type: QUERY_ANALYZER
                name: Judge
                config: { output_key: verdict, input_template: "__s1" }
              - id: agent
                type: RESPONSE_GENERATOR
                name: Agent
                config: { output_key: generated_response, input_template: "{original_query} {verdict}" }
              - id: fallback
                type: RESPONSE_GENERATOR
                name: Fallback
                config: { output_key: generated_response, input_template: "{original_query}" }
            routes:
              - { from: START, to: judge }
              - { from: judge, route: verdict, __s1: agent, __s3: fallback }
              - { from: agent, to: END }
              - { from: fallback, to: END }
        """)
        check = self.validate("A", spec, "yaml", {})
        self.assertTrue(check["valid"], check["issues"])
        graph = check["graph"]
        id_of = {n["name"]: n["nodeId"] for n in graph["nodes"]}
        route = self.single(json.loads(graph["edges"])["conditional_edges"], lambda e: True)
        self.assertEqual(id_of["Judge"], route["from"])
        self.assertEqual({"__s1": id_of["Agent"], "__s3": id_of["Fallback"]}, route["routes"])
        judge = self.config(self.single(graph["nodes"], lambda n: n["name"] == "Judge"))
        self.assertEqual("__s1", judge["input_template"])

    def test_a_for_each_and_an_approval_step_name_their_steps_by_the_editors_node_ids(self):
        per_vendor = ti("""
            specVersion: 1
            name: Per vendor
            steps:
              - id: per_vendor
                type: FOR_EACH
                name: Per vendor
                items:
                  - { vendor: openai, model: gpt-5.4-nano }
                saves: answers
                steps:
                  - id: answer
                    type: RESPONSE_GENERATOR
                    name: Answer
                    config: { output_key: answer, input_template: "{original_query}" }
              - id: agent
                type: RESPONSE_GENERATOR
                name: Agent
                config: { output_key: generated_response, input_template: "{original_query} {answers}" }
            routes:
              - { from: START, to: per_vendor }
              - { from: per_vendor, to: agent }
              - { from: agent, to: END }
        """)
        looped = self.validate("A", per_vendor, "yaml", {})
        self.assertTrue(looped["valid"], looped["issues"])
        loop_ids = {n["name"]: n["nodeId"] for n in looped["graph"]["nodes"]}
        for_each = self.config(self.single(looped["graph"]["nodes"], lambda n: n["name"] == "Per vendor"))
        self.assertEqual([loop_ids["Answer"]], for_each["steps"])

        approved = self.validate("A", APPROVING, "yaml", {})
        self.assertTrue(approved["valid"], approved["issues"])
        ids = {n["name"]: n["nodeId"] for n in approved["graph"]["nodes"]}
        approval = self.config(self.single(approved["graph"]["nodes"], lambda n: n["nodeType"] == "APPROVAL"))
        self.assertEqual(ids["Draft"], approval["show"])
        self.assertEqual(ids["Draft"], approval["send_back"])
        edge = self.single(json.loads(approved["graph"]["edges"])["conditional_edges"], lambda e: True)
        self.assertEqual(ids["Draft"], edge["routes"]["changes"])
        for graph in (looped["graph"], approved["graph"]):
            self.assertIsNone(re.search(r"__s\d", graph["edges"] + ", ".join(n["config"] for n in graph["nodes"])), graph)

    def test_in_the_editor_a_helper_the_account_doesnt_have_yet_is_an_issue(self):
        check = self.validate("A", FIXTURE, "yaml", {})
        self.assertFalse(check["valid"])
        self.assertIsNone(check["graph"])
        messages = [i["message"] for i in check["issues"]]
        self.assertTrue(any("Helper 'Fact checker' isn't in your library" in m for m in messages), messages)
        self.assertTrue(any("Instruction 'Careful answers' isn't in your account" in m for m in messages), messages)
        self.assertEqual(0, self.storage.writes)


class TemplateTest(SpecCase):
    def template(self):
        import reference

        return dict(reference.agent_templates())["claim-comparison.agent.yaml"]

    def test_the_claim_comparison_template_validates_with_a_warning_for_judges_on_an_answer_vendor(self):
        check = self.validate("A", self.template(), "yaml")
        self.assertTrue(check["valid"], check["issues"])
        self.assertEqual({"extract", "align"}, {w["stepId"] for w in check["warnings"]}, check["warnings"])
        self.assertTrue(all("judges answers from OpenAI and xAI on OpenAI" in w["message"] for w in check["warnings"]))
        self.assertTrue(any(k["key"] == "responses_blind" for k in check["readableKeys"]["align"]))
        self.assertTrue(any(k["key"] == "verdict" and k["sourceStepId"] == "reviewer"
                            for k in check["readableKeys"]["check_verdict"]))

    def test_a_template_request_keeps_the_reviewer_steps_built_in_helper_and_writes_nothing(self):
        from items import agent_spec

        request = agent_spec.template_request(self.template(), self.storage)
        self.assertEqual(0, self.storage.writes)
        reviewer = self.single(request["nodes"], lambda n: n["name"] == "Reviewer")
        self.assertIn('"helper":"HLP_REVIEWER"', reviewer["config"])
        self.assertEqual("Claim comparison", request["name"])

    def test_a_step_running_as_a_helper_counts_as_using_it(self):
        import reference
        from items import agent_spec, agents, helpers

        reference.seed(self.storage)
        graph_id = agents.seeded_id("GRP", "agent-template", "claim-comparison.agent.yaml")
        spec = agent_spec.export_spec(self.storage, "System", graph_id)
        reviewer_step = self.single(spec["steps"], lambda s: s["id"] == "reviewer")
        self.assertEqual("reviewer", reviewer_step["config"]["helper"])
        verdict = self.single(spec["routes"], lambda r: r.get("type") == "rules")
        self.assertEqual({"from": "check_the_verdict", "type": "rules", "approved": "END", "fixable": "revise",
                          "unsafe": "revise", "__default__": "END"}, verdict)
        reviewer = helpers.get(self.storage, "System", "HLP_REVIEWER")
        self.assertEqual(["Claim comparison"], [u["name"] for u in reviewer["usedBy"]])


class FormatTest(unittest.TestCase):
    def test_anchors_and_aliases_are_a_syntax_issue_on_their_line_before_any_expansion(self):
        from items import agent_spec

        laughs = "specVersion: 1\nname: x\na0: &a0 [x, x, x]\n" + "".join(
            f"a{i}: &a{i} [*a{i - 1}, *a{i - 1}, *a{i - 1}]\n" for i in range(1, 13)) + "steps: []\n"
        cases = {laughs: 3, "specVersion: 1\nname: x\nsteps: &s [1, *s]\n": 3,
                 "specVersion: 1\nname: &n x\ndescription: *n\n": 2}
        storage = MemoryStorage()
        for text, line in cases.items():
            check = agent_spec.validate(storage, "A", text, None)
            self.assertFalse(check["valid"])
            self.assertEqual(1, len(check["issues"]))
            self.assertEqual("Anchors and aliases (& and *) aren't supported.", check["issues"][0]["message"])
            self.assertEqual(line, check["issues"][0]["line"])

    def test_a_long_step_names_id_still_imports_and_a_renamed_long_helper_name_stays_valid(self):
        from items import agent_spec, helpers

        sid = agent_spec.slug("Search the knowledge base and the web, then summarise what you found", "_")
        self.assertLessEqual(len(sid), 56)
        self.assertTrue(re.fullmatch(r"[A-Za-z][A-Za-z0-9_-]{0,63}", f"{sid}_10"), sid)
        self.assertFalse(sid.endswith("_"))

        long = "A helper whose name is fifty-eight characters long, exactl"
        free = helpers.free_name(long, [helpers.helper(id="H1", name=long, description="d")])
        self.assertTrue(len(free) <= 60 and free.endswith(" (2)"), free)

    def test_the_yaml_writer_keeps_every_text_exactly(self):
        from items import agent_spec

        texts = ["plain", "yes", "No", "true", "null", "~", "12", "1.5", "{item.model}", "a: b", "a #b", "- x", "[x]",
                 "line one\nline two", "two trailing\n\n", "one trailing\n", "  leading spaces\nnext", "tab\tinside",
                 "quotes \" and ' and \\ backslash", "ünïcödé — dash", "", " ", "trailing space ", "middle\n   \nblank-ish"]
        spec = {"texts": texts, "map": {f"k{i}": t for i, t in enumerate(texts)}}
        text = agent_spec.to_yaml(spec)
        self.assertEqual(spec, agent_spec.parse(text, "yaml").root, text)
        self.assertTrue(text.startswith("texts:\n  - plain\n  - \"yes\"\n"), text)

    def test_yes_no_on_and_off_stay_text_in_yaml(self):
        from items import agent_spec

        root = agent_spec.parse("a: yes\nb: off\nc: true\nd: 3\ne: 0.75\nf: null\n", "yaml").root
        self.assertEqual("yes", root["a"])
        self.assertEqual("off", root["b"])
        self.assertIs(True, root["c"])
        self.assertEqual("3", agent_spec.content(root["d"]))
        self.assertEqual("0.75", agent_spec.content(root["e"]))
        self.assertIsNone(root["f"])

    def test_json_is_kotlinx_pretty_print_with_a_trailing_newline_and_numbers_as_written(self):
        from items import agent_spec

        root = agent_spec.loads('{"a":1,"b":[1,0.90,1e5],"c":{},"d":[],"e":{"x":null,"y":"ü\\n"}}')
        self.assertEqual('{\n  "a": 1,\n  "b": [\n    1,\n    0.90,\n    1e5\n  ],\n  "c": {},\n  "d": [],\n'
                         '  "e": {\n    "x": null,\n    "y": "ü\\n"\n  }\n}\n', agent_spec.to_json(root))
        self.assertEqual('{"a":1,"b":[1,0.90,1e5],"c":{},"d":[],"e":{"x":null,"y":"ü\\n"}}', agent_spec.dumps(root))

    def test_yaml_numbers_read_as_kotlin_doubles(self):
        from items import agent_spec

        root = agent_spec.parse("a: 1e5\nb: .5\nc: 1.\nd: 1e-5\ne: 0x1F\nf: 0o17\n", "yaml").root
        self.assertEqual(["100000.0", "0.5", "1.0", "1.0E-5", "31", "15"],
                         [agent_spec.content(root[k]) for k in "abcdef"])
        for text, code in (("a: 99999999999999999999\n", "AGENT_SPEC_NUMBER_TOO_LARGE"),
                           ("a: .inf\n", "AGENT_SPEC_NUMBER_NOT_JSON"), ("a: 1\na: 2\n", "AGENT_SPEC_KEY_TWICE"),
                           ("<<: {a: 1}\n", "AGENT_SPEC_MERGE_KEYS_UNSUPPORTED"), ("", "AGENT_SPEC_EMPTY"),
                           ("[a]: 1\n", "AGENT_SPEC_KEY_NOT_TEXT")):
            with self.assertRaises(agent_spec.SpecSyntaxError) as caught:
                agent_spec.parse(text, "yaml")
            self.assertEqual(code, caught.exception.code, text)

    def test_a_format_that_is_neither_is_refused(self):
        from items import agent_spec
        from items.common import Refused

        with self.assertRaises(Refused) as caught:
            agent_spec.parse("{}", "xml")
        self.assertEqual((400, "AGENT_SPEC_FORMAT_INVALID"), (caught.exception.status, caught.exception.code))
        self.assertEqual("AGENT_SPEC_NOT_JSON", agent_spec.validate(MemoryStorage(), "A", '{"a":', None)["issues"][0]["code"])


class RouteCallsTest(SpecCase):
    """AgentSpecRoutesTest: the request functions the routes call."""

    SPEC = ti("""
        specVersion: 1
        name: Simple
        steps:
          - id: agent
            type: RESPONSE_GENERATOR
            name: Agent
            config:
              output_key: generated_response
              input_template: "{original_query}"
              tools: [web_search]
        routes:
          - { from: START, to: agent }
          - { from: agent, to: END }
    """)

    def test_validate_checks_without_writing_import_creates_the_agent_export_gives_it_back(self):
        from items import agent_spec
        from items.common import Refused

        checked = agent_spec.validate_request(self.storage, "A", {"spec": self.SPEC})
        self.assertIs(True, checked["valid"])
        self.assertEqual(["valid", "issues", "readableKeys", "graph", "warnings"], list(checked))
        self.assertIn("agent", checked["readableKeys"])
        self.assertEqual(0, self.storage.writes)

        imported = agent_spec.import_request(self.storage, "A", {"spec": self.SPEC, "format": "yaml"}, author_id="A")
        self.assertEqual(["agent", "helpersCreated", "helpersReused", "instructionsCreated", "instructionsReused"],
                         list(imported))
        graph_id = imported["agent"]["graphId"]

        as_yaml = agent_spec.export(self.storage, "A", graph_id, None)
        self.assertEqual("application/yaml", as_yaml["contentType"])
        self.assertEqual("simple.agent.yaml", as_yaml["filename"])
        self.assertTrue(as_yaml["text"].startswith("specVersion: 1\nname: Simple\n"), as_yaml["text"])

        as_json = agent_spec.export(self.storage, "A", graph_id, "json")
        self.assertEqual("application/json", as_json["contentType"])
        self.assertEqual(["web_search"], json.loads(as_json["text"])["steps"][0]["config"]["tools"])

        with self.assertRaises(Refused) as unknown:
            agent_spec.export(self.storage, "B", graph_id, None)
        self.assertEqual(404, unknown.exception.status)
        with self.assertRaises(Refused) as xml:
            agent_spec.export(self.storage, "A", graph_id, "xml")
        self.assertEqual((400, "AGENT_SPEC_FORMAT_INVALID"), (xml.exception.status, xml.exception.code))

    def test_an_invalid_import_answers_every_issue_and_its_line_and_writes_nothing(self):
        from items import agent_spec, agent_validation

        broken = self.SPEC.replace("to: END", "to: ENDD").replace("tools: [web_search]",
                                                                  "tools: [web_search]\n      helperIds: [ghost]")
        with self.assertRaises(agent_validation.Invalid) as caught:
            agent_spec.import_request(self.storage, "A", {"spec": broken}, author_id="A")
        body = agent_validation.error_body(caught.exception.issues)
        issues = body["issues"]
        self.assertEqual([11, 14], sorted(i["line"] for i in issues if i["line"] is not None), issues)
        self.assertEqual(["AGENT_SPEC_STEP_HELPER_UNKNOWN", "AGENT_SPEC_ROUTE_TARGET_UNKNOWN"], [i["code"] for i in issues])
        self.assertEqual("AGENT_SPEC_STEP_HELPER_UNKNOWN", body["code"])
        self.assertEqual("ghost", body["params"]["helperId"])
        self.assertEqual(issues[0]["message"], body["error"])
        self.assertEqual(0, self.storage.writes)

    def test_bodies_that_arent_requests_are_refused(self):
        from items import agent_spec
        from items.common import Refused

        for call in (lambda: agent_spec.validate_request(self.storage, "A", None),
                     lambda: agent_spec.validate_request(self.storage, "A", {"spec": 5}),
                     lambda: agent_spec.validate_request(self.storage, "A", {"spec": "x", "stepIds": {"a": 1}}),
                     lambda: agent_spec.render_request(self.storage, "A", {"graph": {"name": "x"}}),
                     lambda: agent_spec.check_request(self.storage, "A", {})):
            with self.assertRaises(Refused) as caught:
                call()
            self.assertEqual((400, "INVALID_REQUEST_FORMAT"), (caught.exception.status, caught.exception.code))
        graph = {"name": "x", "entryPoint": "a", "edges": "{}", "nodes": []}
        with self.assertRaises(Refused) as caught:
            agent_spec.render_request(self.storage, "A", {"graph": graph, "format": "xml"})
        self.assertEqual("AGENT_SPEC_FORMAT_INVALID", caught.exception.code)


if __name__ == "__main__":
    unittest.main()
