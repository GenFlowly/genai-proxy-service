"""The agent validator (engine/items/agent_validation.py, UA-612) and the English of
its message codes (engine/items/agent_messages.py). The cases are the proxy's
GraphValidationServiceTest, GraphDataFlowTest, ApprovalStepValidationTest and
AskBeforeValidationTest, one Python twin per Kotlin case under the same name.

Run with `python -m unittest tests.test_items_agent_validation`.
"""
import pathlib
import re
import unittest

from items import agent_messages, agent_validation
from items.agent_validation import Invalid

ROOT = pathlib.Path(__file__).resolve().parent.parent
KOTLIN_MESSAGES = ROOT.parent / "genai-proxy-server" / "src" / "main" / "kotlin" / "messages"
ENUMS = ("GeneralMessage", "AgentMessage", "AgentSpecMessage", "CodingMessage", "HelperMessage", "VersionMessage")


def vi(step_id, field, message, line=None, code=None, params=None) -> dict:
    """A ValidationIssue as the Kotlin tests build one."""
    return {"stepId": step_id, "field": field, "message": message, "line": line, "code": code, "params": params}


def failure(fn, *args, **kwargs) -> Invalid:
    try:
        fn(*args, **kwargs)
    except Invalid as e:
        return e
    raise AssertionError("no issue raised")


def validate(edges, node_types: dict, entry_point=None):
    agent_validation.validate_agent_update(
        node_ids=list(node_types), node_type_by_id=node_types,
        entry_point=entry_point if entry_point is not None else next(iter(node_types)),
        edges_json=edges, max_iterations=10, name=None, is_default=None, is_only_graph=False, node_patch_configs={})


def validate_config(config: str):
    agent_validation.validate_agent_update(
        node_ids=["NODgen", "NODans"], node_type_by_id={"NODgen": "GENERATION", "NODans": "RESPONSE_GENERATOR"},
        entry_point="NODgen",
        edges_json='{"edges":[{"from":"NODgen","to":"NODans"},{"from":"NODans","to":"__end__"}]}',
        max_iterations=10, name=None, is_default=None, is_only_graph=False,
        node_patch_configs={"NODgen": config, "NODans": '{"output_key":"generated_response"}'})


def _flow(types: dict, configs: dict, entry: str, edges: str, extra: dict):
    for node_id, (node_type, config) in extra.items():
        types[node_id] = node_type
        configs[node_id] = config
    agent_validation.validate_agent_update(
        node_ids=list(types), node_type_by_id=types, entry_point=entry, edges_json=edges, max_iterations=10,
        name=None, is_default=None, is_only_graph=False, node_patch_configs={}, node_configs=configs)


def validate_parallel(parallel_config: str, extra=None, edges=None):
    _flow({"P": "PARALLEL", "A": "GENERATION", "B": "MEMORY", "Z": "RESPONSE_GENERATOR"},
          {"P": parallel_config, "A": '{"output_key":"facts"}', "B": "{}", "Z": '{"output_key":"generated_response"}'},
          "P", edges or '{"edges":[{"from":"P","to":"Z"},{"from":"Z","to":"__end__"}]}', extra or {})


def validate_for_each(for_each_config: str, extra=None, entry="F", edges=None):
    _flow({"F": "FOR_EACH", "A": "GENERATION", "Z": "RESPONSE_GENERATOR"},
          {"F": for_each_config, "A": '{"output_key":"answer","tools":["web_search"]}',
           "Z": '{"output_key":"generated_response"}'},
          entry, edges or '{"edges":[{"from":"F","to":"Z"},{"from":"Z","to":"__end__"}]}', extra or {})


def validate_loop(loop_config: str, extra=None, edges=None):
    _flow({"L": "LOOP", "C": "GENERATION", "R": "QUERY_REWRITER", "Z": "RESPONSE_GENERATOR"},
          {"L": loop_config, "C": '{"output_key":"verdict"}', "R": '{"output_key":"draft"}',
           "Z": '{"output_key":"generated_response"}'},
          "L", edges or '{"edges":[{"from":"L","to":"Z"},{"from":"Z","to":"__end__"}]}', extra or {})


GOOD_LOOP = '{"steps":["C","R"],"exit":{"key":"verdict","type":"value","value":"approved"},"maxPasses":3}'
CLAIMS_CONTRACT = '''[{"key":"answer","label":"Answer","type":"text"},
        {"key":"claims","label":"Claims","type":"list","fields":[
          {"key":"text","label":"Claim","type":"text"},
          {"key":"stance","label":"Stance","type":"choice","choices":["agree","disagree"]}]}]'''
LLM_RANGES = [
    ("max_tokens", 16, 200_000),
    ("max_rounds", 1, 100),
    ("max_turn_tokens", 0, 2_000_000),
    ("compaction_threshold_tokens", 1_000, 1_000_000),
    ("maxToolResultChars", 500, 200_000),
    ("maxWebSearchesHard", 1, 20),
]
ROUTE_NAMES = {"J": "Judge", "R": "Check the verdict", "Z": "Answer", "Y": "Fallback"}
APPROVED_PATH = '{"id":"approved","key":"verdict","op":"is","value":"approved"}'
GOOD_CODING = ('{"agent":"claude-code","model":"opus","workspace":"repo","input_template":"Fix {plan}",'
               '"max_level":"edit","time_limit_minutes":30,"output_key":"coding_result"}')


def step_issues(node_type: str, config: str, changed: bool = True) -> list:
    """Issues with step S (of node_type) before the answering step; changed False leaves S as stored."""
    configs = {"S": config, "Z": '{"output_key":"generated_response"}'}
    return agent_validation.check(
        node_ids=["S", "Z"], node_type_by_id={"S": node_type, "Z": "RESPONSE_GENERATOR"}, entry_point="S",
        edges_json='{"edges":[{"from":"S","to":"Z"},{"from":"Z","to":"__end__"}]}',
        max_iterations=10, name=None, is_default=None, is_only_graph=False,
        node_patch_configs=configs if changed else {}, node_configs=configs)["issues"]


def rules_edge(routes: str, extra: str = "") -> str:
    return '{"from":"R","condition_type":"rules"' + extra + ',"routes":' + routes + "}"


def check_route(paths=None, conditional=None, plain=None) -> dict:
    """Judge writes verdict, then the Route step R leads on to Answer or Fallback."""
    paths = paths if paths is not None else f"[{APPROVED_PATH}]"
    conditional = conditional if conditional is not None else [rules_edge('{"approved":"Z","__default__":"Y"}')]
    edges = ['{"from":"J","to":"R"}', '{"from":"Z","to":"__end__"}', '{"from":"Y","to":"__end__"}'] + (plain or [])
    return agent_validation.check(
        node_ids=["J", "R", "Z", "Y"],
        node_type_by_id={"J": "QUERY_ANALYZER", "R": "ROUTE", "Z": "RESPONSE_GENERATOR", "Y": "RESPONSE_GENERATOR"},
        entry_point="J",
        edges_json='{"edges":[' + ",".join(edges) + '],\n            "conditional_edges":[' + ",".join(conditional) + "]}",
        max_iterations=10, name=None, is_default=None, is_only_graph=False, node_patch_configs={},
        node_configs={
            "J": '{"output_key":"verdict","input_template":"{original_query}"}',
            "R": '{"paths":' + paths + "}",
            "Z": '{"output_key":"generated_response","input_template":"{original_query}"}',
            "Y": '{"output_key":"generated_response","input_template":"{original_query}"}',
        },
        node_names=ROUTE_NAMES)


def validate_coding(coding_config: str):
    agent_validation.validate_agent_update(
        node_ids=["PLAN", "CODE", "Z"],
        node_type_by_id={"PLAN": "GENERATION", "CODE": "CODING_AGENT", "Z": "RESPONSE_GENERATOR"},
        entry_point="PLAN",
        edges_json='{"edges":[{"from":"PLAN","to":"CODE"},{"from":"CODE","to":"Z"},{"from":"Z","to":"__end__"}]}',
        max_iterations=10, name=None, is_default=None, is_only_graph=False, node_patch_configs={},
        node_configs={
            "PLAN": '{"output_key":"plan","input_template":"{original_query}"}',
            "CODE": coding_config,
            "Z": '{"output_key":"generated_response","input_template":"{coding_result}"}',
        })


def coding_issues(coding_config: str) -> list:
    return failure(validate_coding, coding_config).issues


class GraphValidationServiceTest(unittest.TestCase):

    def test_multi_way_value_conditional_with_default_route_passes(self):
        validate(
            '''{"edges":[{"from":"B","to":"__end__"},{"from":"C","to":"__end__"},{"from":"D","to":"__end__"}],
                "conditional_edges":[{"from":"A","condition_key":"sentiment","condition_type":"value",
                "routes":{"positive":"B","negative":"C","__default__":"D"}}]}''',
            {"A": "GENERATION", "B": "GENERATION", "C": "GENERATION", "D": "GENERATION"})

    def test_blank_condition_key_is_rejected_arbitrary_keys_are_accepted(self):
        node_types = {"A": "GENERATION", "B": "GENERATION", "C": "GENERATION"}

        def edges_for(key):
            return ('{"edges":[{"from":"B","to":"__end__"},{"from":"C","to":"__end__"}],\n'
                    '"conditional_edges":[{"from":"A","condition_key":"' + key + '","routes":{"true":"B","false":"C"}}]}')

        validate(edges_for("my_custom_output"), node_types)
        self.assertIn("blank condition_key", str(failure(validate, edges_for(" "), node_types)))

    def test_bool_conditional_must_have_exactly_true_and_false_routes(self):
        e = failure(validate, '''{"edges":[{"from":"B","to":"__end__"}],
                    "conditional_edges":[{"from":"A","condition_key":"needs_rewrite","routes":{"true":"B"}}]}''',
                    {"A": "GENERATION", "B": "GENERATION"})
        self.assertIn("'true' and 'false'", str(e))

    def test_acyclic_branching_without_a_reflection_node_passes(self):
        validate('''{"edges":[{"from":"B","to":"__end__"},{"from":"C","to":"__end__"}],
                "conditional_edges":[{"from":"A","condition_key":"needs_rewrite","routes":{"true":"B","false":"C"}}]}''',
                 {"A": "QUERY_ANALYZER", "B": "GENERATION", "C": "GENERATION"})

    def test_non_tool_cycle_is_rejected(self):
        cyclic = '''{"edges":[{"from":"A","to":"B"}],
            "conditional_edges":[{"from":"B","condition_key":"needs_more_context","routes":{"true":"A","false":"__end__"}}]}'''
        self.assertIn("cycle", str(failure(validate, cyclic, {"A": "GENERATION", "B": "GENERATION"})))

    def test_tool_route_cycle_passes(self):
        validate('''{"edges":[{"from":"T","to":"A"}],
                "conditional_edges":[{"from":"A","condition_key":"tool_calls","condition_type":"tool_route",
                "routes":{"builtin":"T","caller":"__end__","none":"__end__"}}]}''',
                 {"A": "RESPONSE_GENERATOR", "T": "TOOL_EXECUTOR"})

    def test_tool_route_edge_needs_no_condition_key(self):
        validate('''{"edges":[{"from":"T","to":"A"}],
                "conditional_edges":[{"from":"A","condition_type":"tool_route",
                "routes":{"builtin":"T","caller":"__end__","none":"__end__"}}]}''',
                 {"A": "RESPONSE_GENERATOR", "T": "TOOL_EXECUTOR"})
        e = failure(validate, '''{"edges":[{"from":"B","to":"__end__"},{"from":"C","to":"__end__"}],
                    "conditional_edges":[{"from":"A","routes":{"true":"B","false":"C"}}]}''',
                    {"A": "GENERATION", "B": "GENERATION", "C": "GENERATION"})
        self.assertIn("condition_key", str(e))

    def test_non_tool_cycle_is_rejected_even_when_a_tool_route_edge_exists(self):
        e = failure(validate, '''{"edges":[{"from":"A","to":"B"},{"from":"T","to":"A"}],
                    "conditional_edges":[
                        {"from":"B","condition_key":"needs_more_context","routes":{"true":"A","false":"__end__"}},
                        {"from":"A","condition_key":"tool_calls","condition_type":"tool_route",
                         "routes":{"builtin":"T","caller":"__end__","none":"__end__"}}]}''',
                    {"A": "RESPONSE_GENERATOR", "B": "GENERATION", "T": "TOOL_EXECUTOR"})
        self.assertIn("cycle", str(e))

    def test_nodes_reachable_only_through_a_tool_route_edge_are_still_reachable(self):
        validate('''{"edges":[{"from":"T","to":"A"}],
                "conditional_edges":[{"from":"A","condition_key":"tool_calls","condition_type":"tool_route",
                "routes":{"builtin":"T","caller":"__end__","none":"__end__"}}]}''',
                 {"A": "RESPONSE_GENERATOR", "T": "TOOL_EXECUTOR"}, entry_point="A")

    def test_plain_edge_cycle_is_also_caught(self):
        e = failure(validate, '{"edges":[{"from":"A","to":"B"},{"from":"B","to":"A"}],"conditional_edges":[]}',
                    {"A": "GENERATION", "B": "GENERATION"})
        self.assertIn("cycle", str(e))

    def test_every_allowed_node_type_passes_including_human_input(self):
        validate('{"edges":[{"from":"A","to":"B"},{"from":"B","to":"C"},{"from":"C","to":"__end__"}]}',
                 {"A": "MEMORY", "B": "HUMAN_INPUT", "C": "GENERATION"})

    def test_a_stored_node_of_a_removed_type_doesnt_block_an_update(self):
        for old in ("RETRIEVAL", "WEB_SEARCH", "RESPONSE_GENERATOR_WITH_REFLECTION"):
            validate('{"edges":[{"from":"A","to":"B"},{"from":"B","to":"__end__"}]}', {"A": "MEMORY", "B": old})

    def test_temperature_from_0_to_2_or_unset_is_accepted(self):
        for value in ("0", "0.2", "0.7", "1.0", "2", "null"):
            validate_config('{"output_key":"summary","temperature":' + value + "}")
        validate_config('{"output_key":"summary"}')

    def test_temperature_outside_0_to_2_or_not_a_number_is_rejected_with_the_step_id(self):
        for value in ("3.0", "-1", '"abc"', '"0.5"', "true", "[1]"):
            e = failure(validate_config, '{"output_key":"summary","temperature":' + value + "}")
            self.assertTrue(str(e).startswith("Node 'NODgen': temperature must be a number from 0 to 2"), str(e))

    def test_a_well_formed_output_contract_is_accepted(self):
        validate_config('{"output":' + CLAIMS_CONTRACT + "}")
        validate_config('{"output":null}')

    def test_a_malformed_output_contract_is_rejected_naming_the_field(self):
        cases = {
            "[]": "output must be a non-empty list of fields.",
            '[{"key":"1st","label":"x","type":"text"}]': "output[0] needs a key of letters",
            '[{"key":"a","label":"A","type":"text"},{"key":"a","label":"B","type":"text"}]': "output has the key 'a' twice.",
            '[{"key":"a","type":"text"}]': "output.a needs a label.",
            '[{"key":"a","label":"A","type":"date"}]': "output.a has type 'date'; use one of text, number, list, choice.",
            '[{"key":"a","label":"A","type":"choice"}]': "output.a is a choice and needs a list of choices.",
            '[{"key":"c","label":"C","type":"list","fields":[{"key":"s","label":"S","type":"choice","choices":[]}]}]':
                "output.c.fields.s is a choice and needs a list of choices.",
        }
        for contract, message in cases.items():
            e = str(failure(validate_config, '{"output":' + contract + "}"))
            self.assertTrue(e.startswith("Node 'NODgen': ") and message in e, e)

    def test_a_parallel_step_with_two_branches_is_accepted_and_its_steps_count_as_reachable(self):
        validate_parallel('{"branches":[["A"],["B"]],"join":["facts"]}')

    def test_a_malformed_parallel_step_is_rejected_with_what_to_fix(self):
        cases = [
            ('{"branches":[["A"]],"join":["facts"]}', {}, "needs two or more branches"),
            ('{"branches":[["A"],[]],"join":["facts"]}', {}, "needs two or more branches"),
            ('{"branches":[["A"],["B"]]}', {}, "names the keys its join waits for"),
            ('{"branches":[["A"],["X"]],"join":["facts"]}', {}, "branch 2 names unknown step 'X'"),
            ('{"branches":[["A"],["A"]],"join":["facts"]}', {}, "Step 'A' is in more than one Parallel branch."),
            ('{"branches":[["A"],["T"]],"join":["facts"]}', {"T": ("TOOL_EXECUTOR", "{}")},
             "holds LLM and Memory steps only ('T' is TOOL_EXECUTOR)"),
            ('{"branches":[["A"],["Z"]],"join":["facts"]}', {}, "'Z' has edges of its own"),
            ('{"branches":[["A"],["W"]],"join":["facts"]}', {"W": ("GENERATION", '{"output_key":"generated_response"}')},
             "'W' writes the answer"),
            ('{"branches":[["A"],["D"]],"join":["facts"]}', {"D": ("GENERATION", '{"input_template":"{original_query}"}')},
             "'D' writes the answer"),
            ('{"branches":[["A"],["U"]],"join":["facts"]}', {"U": ("GENERATION", '{"output_key":"x","tools":["web_search"]}')},
             "'U' calls tools"),
        ]
        for config, extra, message in cases:
            e = str(failure(validate_parallel, config, extra))
            self.assertIn(message, e, config)

    def test_a_branch_step_outside_any_parallel_step_is_still_unreachable(self):
        e = str(failure(validate_parallel, '{"branches":[["A"],["B"]],"join":["facts"]}', {"Q": ("GENERATION", "{}")}))
        self.assertIn("unreachable from entryPoint 'P': Q", e)

    def test_a_for_each_step_over_fixed_items_or_items_from_is_accepted_its_steps_may_search_the_web(self):
        validate_for_each('{"items":[{"vendor":"openai","model":"gpt-5.4-nano"},{"vendor":"xai","model":"grok-4.3"}],'
                          '"steps":["A"],"saves":"answers"}')
        validate_for_each('{"itemsFrom":"claims","steps":["A"],"saves":"evidence","maxParallel":2,"maxItems":40}',
                          extra={"X": ("GENERATION", '{"output_key":"claims"}')}, entry="X",
                          edges='{"edges":[{"from":"X","to":"F"},{"from":"F","to":"Z"},{"from":"Z","to":"__end__"}]}')

    def test_a_for_each_step_may_save_its_results_blind_and_need_vendors_with_keys(self):
        validate_for_each('{"items":[{"vendor":"openai","model":"gpt-5.4-nano"},{"vendor":"xai","model":"grok-4.3"}],'
                          '"steps":["A"],"saves":"answers","blind":"answers_blind","minKeyedVendors":2}')
        cases = [
            ('{"items":[{"vendor":"openai","model":"m"}],"steps":["A"],"saves":"answers","blind":"answers"}',
             "blind names the key"),
            ('{"items":[{"vendor":"openai","model":"m"}],"steps":["A"],"saves":"answers","blind":"bad key"}',
             "blind names the key"),
            ('{"itemsFrom":"claims","steps":["A"],"saves":"answers","minKeyedVendors":2}',
             "minKeyedVendors needs a fixed list of items that name their vendor"),
            ('{"items":[{"vendor":"openai","model":"m"}],"steps":["A"],"saves":"answers","minKeyedVendors":0}',
             "minKeyedVendors must be a whole number from 1 to 10"),
        ]
        for config, message in cases:
            extra = {"X": ("GENERATION", '{"output_key":"claims"}')} if "itemsFrom" in config else {}
            e = str(failure(validate_for_each, config, extra, entry="X" if extra else "F",
                            edges='{"edges":[{"from":"X","to":"F"},{"from":"F","to":"Z"},{"from":"Z","to":"__end__"}]}'
                            if extra else None))
            self.assertIn(message, e, config)

    def test_a_for_each_steps_label_is_a_template_that_names_each_branch_from_its_item(self):
        validate_for_each('{"items":[{"claim":"c"}],"steps":["A"],"saves":"answers","maxParallel":10,"label":"{item.claim}"}')
        validate_for_each('{"items":[{"vendor":"openai","model":"m"}],"steps":["A"],"saves":"answers",'
                          '"label":"{item.vendor} · {item.model}"}')

    def test_a_step_that_judges_a_for_eachs_vendors_on_one_of_them_is_a_warning_not_an_issue(self):
        types = {"F": "FOR_EACH", "A": "GENERATION", "J": "QUERY_ANALYZER", "Z": "RESPONSE_GENERATOR"}

        def run(judge_vendor):
            return agent_validation.check(
                node_ids=list(types), node_type_by_id=types, entry_point="F",
                edges_json='{"edges":[{"from":"F","to":"J"},{"from":"J","to":"Z"},{"from":"Z","to":"__end__"}]}',
                max_iterations=10, name=None, is_default=None, is_only_graph=False, node_patch_configs={},
                node_configs={
                    "F": '{"items":[{"vendor":"openai","model":"gpt-5.4-nano"},{"vendor":"xai","model":"grok-4.3"}],'
                         '"steps":["A"],"saves":"answers","blind":"answers_blind"}',
                    "A": '{"output_key":"answer"}',
                    "J": '{"output_key":"verdict","vendor":"' + judge_vendor +
                         '","model_override":"m","input_template":"{answers_blind}"}',
                    "Z": '{"output_key":"generated_response","input_template":"{verdict}"}',
                })

        same = run("OPENAI")
        self.assertEqual([], same["issues"])
        self.assertEqual(["J"], [w["stepId"] for w in same["warnings"]])
        self.assertEqual(1, len(same["warnings"]))
        self.assertIn("judges answers from OpenAI and xAI on OpenAI", same["warnings"][0]["message"])
        self.assertEqual([], run("moonshot")["warnings"])

    def test_a_malformed_for_each_step_is_rejected_with_what_to_fix(self):
        cases = [
            ('{"items":[1],"saves":"answers"}', {}, "lists the steps each branch runs"),
            ('{"steps":["A"],"saves":"answers"}', {}, "fixed list of items or itemsFrom a key, one of the two"),
            ('{"items":[1],"itemsFrom":"claims","steps":["A"],"saves":"answers"}', {}, "one of the two"),
            ('{"items":{"a":1},"steps":["A"],"saves":"answers"}', {}, "items is a list"),
            ('{"itemsFrom":" ","steps":["A"],"saves":"answers"}', {}, "itemsFrom names the key"),
            ('{"items":[1],"steps":["A"]}', {}, "saves names the key its results go to"),
            ('{"items":[1],"steps":["A"],"saves":"generated_response"}', {}, "never the answer"),
            ('{"items":[1],"steps":["A"],"saves":"answers","maxParallel":0}', {},
             "maxParallel must be a whole number from 1 to 10"),
            ('{"items":[1],"steps":["A"],"saves":"answers","maxParallel":11}', {},
             "maxParallel must be a whole number from 1 to 10"),
            ('{"items":[1],"steps":["A"],"saves":"answers","label":5}', {}, "label must be text"),
            ('{"items":[1],"steps":["A"],"saves":"answers","maxItems":"20"}', {},
             "maxItems must be a whole number from 1 to 100"),
            ('{"items":[1,2,3],"steps":["A"],"saves":"answers","maxItems":2}', {}, "has 3 items; it runs at most 2"),
            ('{"items":[1],"steps":["X"],"saves":"answers"}', {}, "names unknown step 'X'"),
            ('{"items":[1],"steps":["Z"],"saves":"answers"}', {},
             "'Z' has edges of its own; the For each step sets a branch's order"),
            ('{"items":[1],"steps":["H"],"saves":"answers"}',
             {"H": ("GENERATION", '{"output_key":"x","tools":["spawn_agent"]}')}, "'H' uses helpers"),
            ('{"items":[1],"steps":["Q"],"saves":"answers"}',
             {"Q": ("GENERATION", '{"output_key":"x","tools":["ask_user"]}')}, "'Q' asks the person; only steps outside"),
            ('{"items":[1],"steps":["W"],"saves":"answers"}',
             {"W": ("GENERATION", '{"output_key":"generated_response"}')}, "'W' writes the answer"),
            ('{"items":[1],"steps":["D"],"saves":"answers"}',
             {"D": ("GENERATION", '{"input_template":"{item}"}')}, "'D' writes the answer"),
        ]
        for config, extra, message in cases:
            self.assertIn(message, str(failure(validate_for_each, config, extra)), config)

    def test_a_step_cant_sit_inside_both_a_parallel_and_a_for_each_step(self):
        e = str(failure(validate_for_each, '{"items":[1],"steps":["A"],"saves":"answers"}', {
            "P": ("PARALLEL", '{"branches":[["A"],["B"]],"join":["answer"]}'),
            "B": ("MEMORY", "{}"),
        }))
        self.assertIn("Step 'A' is inside both 'F' and 'P'.", e)

    def test_a_loop_step_with_an_exit_route_and_a_pass_cap_is_accepted(self):
        validate_loop(GOOD_LOOP)
        validate_loop('{"steps":["C"],"exit":{"key":"verdict","type":"list_empty"},"maxPasses":10}',
                      extra={"R": ("MEMORY", "{}")},
                      edges='{"edges":[{"from":"L","to":"R"},{"from":"R","to":"Z"},{"from":"Z","to":"__end__"}]}')

    def test_a_step_inside_a_loop_may_write_the_answer_by_name_or_as_a_generation_steps_default(self):
        writer_loop = '{"steps":["W","C"],"exit":{"key":"verdict","type":"value","value":"approved"},"maxPasses":3}'
        for writer in ('{"output_key":"generated_response"}', '{"input_template":"{original_query}"}'):
            validate_loop(writer_loop, extra={
                "W": ("GENERATION", writer),
                "C": ("QUERY_ANALYZER", '{"output_key":"verdict","input_template":"Answer: {generated_response}"}'),
                "R": ("MEMORY", "{}"),
                "Z": ("MEMORY", "{}"),
            }, edges='{"edges":[{"from":"L","to":"R"},{"from":"R","to":"Z"},{"from":"Z","to":"__end__"}]}')

    def test_a_loop_without_an_exit_route_or_a_cap_or_with_a_bad_one_is_rejected(self):
        cases = [
            ('{"exit":{"key":"verdict","value":"approved"},"maxPasses":3}', "lists the steps each pass runs"),
            ('{"steps":["C","R"],"maxPasses":3}', "a Loop step needs an exit route"),
            ('{"steps":["C","R"],"exit":{"key":"verdict","value":"approved"}}', "a Loop step needs a pass cap (maxPasses)"),
            ('{"steps":["C","R"],"exit":{"value":"approved"},"maxPasses":3}', "the exit route names the key it checks"),
            ('{"steps":["C","R"],"exit":{"key":"verdict","type":"regex"},"maxPasses":3}',
             "type is value, bool or list_empty (got regex)"),
            ('{"steps":["C","R"],"exit":{"key":"verdict","type":"value"},"maxPasses":3}',
             "names the value (or values) that end the loop"),
            ('{"steps":["C","R"],"exit":{"key":"verdict","value":"approved"},"maxPasses":11}',
             "maxPasses must be a whole number from 1 to 10"),
            ('{"steps":["C","Z"],"exit":{"key":"verdict","value":"approved"},"maxPasses":3}',
             "'Z' has edges of its own; the Loop step sets the order of its steps"),
        ]
        for config, message in cases:
            self.assertIn(message, str(failure(validate_loop, config)), config)

    def test_a_rules_issue_carries_its_code_and_params_with_its_english_unchanged(self):
        contract = failure(validate_config, '{"output":[{"key":"1st","label":"x","type":"text"}]}')
        self.assertEqual([vi("NODgen", "config",
                             "Node 'NODgen': output[0] needs a key of letters, digits and '_' (not starting with a digit).",
                             None, "AGENT_OUTPUT_FIELD_KEY_INVALID", {"nodeId": "NODgen", "path": "output[0]"})],
                         contract.issues)

        loop = [i for i in failure(validate_loop, '{"steps":["C","Z"],"exit":{"key":"verdict","value":"approved"},'
                                                  '"maxPasses":3}').issues if i["code"] == "AGENT_LOOP_STEP_HAS_EDGES"]
        self.assertEqual(1, len(loop))
        self.assertEqual(("L", "config"), (loop[0]["stepId"], loop[0]["field"]))
        self.assertEqual("Node 'L': 'Z' has edges of its own; the Loop step sets the order of its steps.", loop[0]["message"])
        self.assertEqual({"nodeId": "L", "stepId": "Z"}, loop[0]["params"])

        for_each = [i for i in failure(validate_for_each, '{"items":[1],"steps":["A"],"saves":"answers","maxParallel":0}').issues
                    if i["code"] == "AGENT_FLOW_SETTING_OUT_OF_RANGE"]
        self.assertEqual(1, len(for_each))
        self.assertEqual("Node 'F': maxParallel must be a whole number from 1 to 10.", for_each[0]["message"])
        self.assertEqual({"nodeId": "F", "setting": "maxParallel", "min": "1", "max": "10"}, for_each[0]["params"])

        branch = [i for i in failure(validate_parallel, '{"branches":[["A"],["X"]],"join":["facts"]}').issues
                  if i["code"] == "AGENT_BRANCH_STEP_UNKNOWN"]
        self.assertEqual(1, len(branch))
        self.assertEqual("Node 'P' branch 2 names unknown step 'X'.", branch[0]["message"])
        self.assertEqual({"nodeId": "P", "branch": "2", "stepId": "X"}, branch[0]["params"])

    # ── Rule 26: a step's run settings ───────────────────────────────────────

    def test_an_llm_steps_settings_at_either_end_of_their_range_or_unset_are_accepted(self):
        low = ",".join(f'"{k}":{lo}' for k, lo, _ in LLM_RANGES)
        high = ",".join(f'"{k}":{hi}' for k, _, hi in LLM_RANGES)
        unset = ",".join(f'"{k}":null' for k, _, _ in LLM_RANGES)
        for config in (
            '{"output_key":"notes",' + low + ',"compaction_model":"gpt-5.4-nano","helper":"HLP1","temperature":0.35}',
            '{"output_key":"notes",' + high + ',"compaction_model":"","helper":""}',
            '{"output_key":"notes",' + unset + ',"compaction_model":null,"helper":null}',
        ):
            self.assertEqual([], step_issues("QUERY_ANALYZER", config), config)

    def test_an_llm_steps_whole_number_setting_out_of_its_range_is_an_issue_on_that_setting(self):
        for setting, low, high in LLM_RANGES:
            for value in (f"{low - 1}", f"{high + 1}", f'"{low}"', "1.5", "true", "[1]"):
                issues = step_issues("GENERATION", '{"output_key":"notes","' + setting + '":' + value + "}")
                self.assertEqual(
                    [vi("S", setting, f"Node 'S': {setting} must be a whole number from {low} to {high}.", None,
                        "AGENT_FLOW_SETTING_OUT_OF_RANGE", {"nodeId": "S", "setting": setting, "min": f"{low}", "max": f"{high}"})],
                    issues, f"{setting} = {value}")

    def test_each_setting_out_of_range_is_its_own_issue(self):
        issues = step_issues("GENERATION", '{"output_key":"notes","max_tokens":0,"max_rounds":101,"temperature":3}')
        self.assertEqual(["config", "max_tokens", "max_rounds"], [i["field"] for i in issues])
        self.assertEqual(["AGENT_NODE_TEMPERATURE_INVALID", "AGENT_FLOW_SETTING_OUT_OF_RANGE", "AGENT_FLOW_SETTING_OUT_OF_RANGE"],
                         [i["code"] for i in issues])

    def test_an_llm_steps_compaction_model_and_helper_are_text(self):
        for setting in ("compaction_model", "helper"):
            for value in ("5", "true", '["x"]', "{}"):
                issues = step_issues("GENERATION", '{"output_key":"notes","' + setting + '":' + value + "}")
                self.assertEqual([vi("S", setting, f"Node 'S': {setting} must be text.", None,
                                     "AGENT_STEP_SETTING_TEXT_INVALID", {"nodeId": "S", "setting": setting})],
                                 issues, f"{setting} = {value}")

    def test_a_tools_steps_result_size_and_hard_search_cap_are_in_range(self):
        self.assertEqual([], step_issues("TOOL_EXECUTOR",
                                         '{"tools":["web_search"],"max_tool_result_chars":500,"max_web_searches_hard":20}'))
        self.assertEqual([], step_issues("TOOL_EXECUTOR",
                                         '{"tools":["web_search"],"max_tool_result_chars":200000,"max_web_searches_hard":1}'))
        cases = [
            ("max_tool_result_chars", "499", "from 500 to 200000"),
            ("max_tool_result_chars", "200001", "from 500 to 200000"),
            ("max_web_searches_hard", "0", "from 1 to 20"),
            ("max_web_searches_hard", "21", "from 1 to 20"),
        ]
        for setting, value, span in cases:
            issues = step_issues("TOOL_EXECUTOR", '{"tools":["web_search"],"' + setting + '":' + value + "}")
            self.assertEqual(1, len(issues))
            self.assertEqual(("S", setting), (issues[0]["stepId"], issues[0]["field"]))
            self.assertEqual(f"Node 'S': {setting} must be a whole number {span}.", issues[0]["message"])

    def test_a_memory_steps_recency_weight_and_half_life_are_numbers_in_range(self):
        self.assertEqual([], step_issues("MEMORY", '{"recall_recency_weight":0,"recall_half_life_days":0.1}'))
        self.assertEqual([], step_issues("MEMORY", '{"recall_recency_weight":5,"recall_half_life_days":3650}'))
        self.assertEqual([], step_issues("MEMORY", '{"recall_recency_weight":0.2,"recall_half_life_days":30}'))
        cases = [
            ("recall_recency_weight", "-0.1", ("0", "5")),
            ("recall_recency_weight", "5.5", ("0", "5")),
            ("recall_recency_weight", '"0.2"', ("0", "5")),
            ("recall_half_life_days", "0.05", ("0.1", "3650")),
            ("recall_half_life_days", "3651", ("0.1", "3650")),
        ]
        for setting, value, (low, high) in cases:
            self.assertEqual(
                [vi("S", setting, f"Node 'S': {setting} must be a number from {low} to {high}.", None,
                    "AGENT_STEP_SETTING_NUMBER_OUT_OF_RANGE", {"nodeId": "S", "setting": setting, "min": low, "max": high})],
                step_issues("MEMORY", '{"' + setting + '":' + value + "}"), f"{setting} = {value}")

    def test_a_setting_is_checked_on_the_kind_of_step_that_takes_it(self):
        self.assertEqual([], step_issues("GENERATION", '{"output_key":"notes","max_tool_result_chars":1,"max_web_searches_hard":99}'))
        self.assertEqual([], step_issues("TOOL_EXECUTOR", '{"tools":[],"maxToolResultChars":1,"max_tokens":0}'))
        self.assertEqual([], step_issues("MEMORY", '{"max_tokens":0,"max_rounds":0}'))

    def test_a_steps_settings_are_checked_when_it_changes_so_an_agent_saved_before_stays_editable(self):
        self.assertEqual([], step_issues("GENERATION", '{"output_key":"notes","max_tokens":0}', changed=False))
        self.assertEqual([], step_issues("MEMORY", '{"recall_half_life_days":0}', changed=False))

    # ── Route steps ──────────────────────────────────────────────────────────

    def test_a_route_step_with_its_paths_and_otherwise_is_accepted_with_or_without_a_blank_condition_key(self):
        paths = '[' + APPROVED_PATH + ''',
            {"id":"high","key":"verdict.score","op":"greater_than","value":"0.8"},
            {"id":"low","key":"verdict.score","op":"less_than","value":2},
            {"id":"none","key":"verdict","op":"is_empty"},
            {"id":"some","key":"verdict","op":"is_not_empty","value":null},
            {"id":"has","key":"verdict","op":"contains","value":"ok"},
            {"id":"hasnt","key":"verdict","op":"not_contains","value":"bad"},
            {"id":"other","key":"verdict","op":"is_not","value":"approved"}]'''
        routes = ('{"approved":"Z","high":"Z","low":"Y","none":"Y","some":"Y","has":"Z","hasnt":"Y","other":"Z",'
                  '"__default__":"Z"}')
        for extra in ("", ',"condition_key":""', ',"condition_key":" "'):
            self.assertEqual([], check_route(paths, [rules_edge(routes, extra)])["issues"], extra)

    def test_a_route_type_that_isnt_one_of_the_six_is_rejected_naming_the_step(self):
        found = check_route(conditional=[
            rules_edge('{"approved":"Z","__default__":"Y"}'),
            '{"from":"J","condition_key":"verdict","condition_type":"regex","routes":{"a":"R"}}'])["issues"][0]
        allowed = "bool, list_empty, value, tool_route, rules, approval"
        self.assertEqual(vi("J", "edges", "Step “Judge” has an unknown route type “regex”; use one of " + allowed + ".",
                            None, "AGENT_CONDITIONAL_EDGE_TYPE_INVALID",
                            {"name": "Judge", "conditionType": "regex", "allowed": allowed}), found)

    def test_only_a_route_step_routes_by_rules(self):
        issues = [i for i in check_route(
            plain=['{"from":"R","to":"Z"}'],
            conditional=['{"from":"J","condition_type":"rules","routes":{"approved":"R","__default__":"R"}}'],
        )["issues"] if i["code"] == "AGENT_RULES_EDGE_NOT_FROM_ROUTE"]
        self.assertEqual([("J", "Step “Judge” routes by rules, which only a Route step can do.")],
                         [(i["stepId"], i["message"]) for i in issues])

    def test_a_route_step_leads_on_only_through_one_rules_edge(self):
        cases = [
            ("a plain edge too", check_route(plain=['{"from":"R","to":"Z"}'])),
            ("plain edges alone", check_route(conditional=[], plain=['{"from":"R","to":"Z"}', '{"from":"R","to":"Y"}'])),
            ("a value edge", check_route(conditional=[
                '{"from":"R","condition_key":"verdict","condition_type":"value","routes":{"approved":"Z","__default__":"Y"}}'])),
            ("two rules edges", check_route(conditional=[
                rules_edge('{"approved":"Z","__default__":"Y"}'), rules_edge('{"approved":"Y","__default__":"Z"}')])),
        ]
        for case, result in cases:
            self.assertEqual([vi("R", "edges", "Route “Check the verdict” leads on only through its paths and Otherwise.",
                                 None, "AGENT_ROUTE_EDGES_INVALID", {"name": "Check the verdict"})],
                             result["issues"], case)

    def test_a_route_steps_edge_needs_otherwise_and_exactly_its_paths(self):
        def codes(routes, paths=None):
            return [(i["stepId"], i["field"], i["message"])
                    for i in check_route(paths or f"[{APPROVED_PATH}]", [rules_edge(routes)])["issues"] if i["stepId"] == "R"]

        self.assertEqual([("R", "edges", "Route “Check the verdict” needs an Otherwise path.")], codes('{"approved":"Z"}'))
        self.assertEqual([("R", "edges", "Route “Check the verdict” leads on from “maybe”, which isn't one of its paths.")],
                         codes('{"approved":"Z","maybe":"Z","__default__":"Y"}'))
        self.assertEqual([("R", "edges", "Route “Check the verdict”: connect path “fixable” to a step or End.")],
                         codes('{"approved":"Z","__default__":"Y"}',
                               f'[{APPROVED_PATH},{{"id":"fixable","key":"verdict","op":"is","value":"fixable"}}]'))
        self.assertEqual([
            ("R", "edges", "Route “Check the verdict” needs an Otherwise path."),
            ("R", "edges", "Route “Check the verdict”: connect path “approved” to a step or End."),
        ], [(i["stepId"], i["field"], i["message"]) for i in check_route(conditional=[])["issues"] if i["stepId"] == "R"])

    def test_a_route_steps_paths_are_checked_one_by_one(self):
        ops = "is, is_not, contains, not_contains, is_empty, is_not_empty, greater_than, less_than"
        cases = [
            ("[]", "Route “Check the verdict” needs at least one path."),
            ('[{"key":"verdict","op":"is","value":"approved"}]', "Route “Check the verdict”: path 1 needs an id."),
            (f'[{APPROVED_PATH},"oops"]', "Route “Check the verdict”: path 2 needs an id."),
            ('[{"id":"__default__","key":"verdict","op":"is","value":"approved"}]',
             "Route “Check the verdict”: path 1 can't be called __default__, which is Otherwise."),
            (f"[{APPROVED_PATH},{APPROVED_PATH}]", "Route “Check the verdict” has two paths called “approved”."),
            ('[{"id":"approved","key":" ","op":"is","value":"approved"}]',
             "Route “Check the verdict”: path “approved” needs a key to check."),
            ('[{"id":"approved","key":"verdict","op":"matches","value":"a"}]',
             "Route “Check the verdict”: path “approved” has an unknown comparison “matches”; use one of " + ops + "."),
            ('[{"id":"approved","key":"verdict","op":"is","value":" "}]',
             "Route “Check the verdict”: path “approved” needs a value to compare with."),
            ('[{"id":"approved","key":"verdict","op":"contains"}]',
             "Route “Check the verdict”: path “approved” needs a value to compare with."),
            ('[{"id":"approved","key":"verdict","op":"greater_than","value":"high"}]',
             "Route “Check the verdict”: path “approved” compares with a number, and “high” isn't one."),
        ]
        for paths, message in cases:
            issues = check_route(paths)["issues"]
            self.assertTrue(any(i["stepId"] == "R" and i["field"] == "config" and i["message"] == message for i in issues),
                            f"{paths}: {issues}")

    def test_a_route_step_inside_a_flow_step_is_still_refused(self):
        e = str(failure(validate_loop, GOOD_LOOP.replace('"R"]', '"Q"]'),
                        extra={"Q": ("ROUTE", '{"paths":[' + APPROVED_PATH + "]}")}))
        self.assertIn("holds LLM and Memory steps only ('Q' is ROUTE)", e)

    def test_a_raw_cycle_outside_a_loop_step_is_still_rejected(self):
        e = str(failure(validate_loop, GOOD_LOOP,
                        extra={"A": ("GENERATION", '{"output_key":"a"}'), "B": ("GENERATION", '{"output_key":"b"}')},
                        edges='{"edges":[{"from":"L","to":"A"},{"from":"A","to":"B"},{"from":"B","to":"A"},'
                              '{"from":"B","to":"Z"},{"from":"Z","to":"__end__"}]}'))
        self.assertIn("cycle", e.lower())

    # ── Coding agent steps ───────────────────────────────────────────────────

    def test_a_coding_agent_step_on_the_main_path_is_accepted_with_or_without_its_optional_settings(self):
        validate_coding(GOOD_CODING)
        validate_coding('{"agent":"codex","workspace":"repo","input_template":"Fix {plan}"}')
        for agent in ("claude-code", "codex", "opencode"):
            validate_coding(GOOD_CODING.replace("claude-code", agent))
        for level in ("read", "edit", "edit_and_run"):
            validate_coding(GOOD_CODING.replace('"max_level":"edit"', f'"max_level":"{level}"'))
        for minutes in (1, 60):
            validate_coding(GOOD_CODING.replace('"time_limit_minutes":30', f'"time_limit_minutes":{minutes}'))

    def test_a_coding_agent_steps_settings_are_checked_each_on_its_field_with_its_code(self):
        issues = coding_issues('{"agent":"aider","workspace":"  ","max_level":"admin","time_limit_minutes":61}')
        self.assertEqual([
            ("agent", "CODING_AGENT_UNKNOWN_AGENT", {"nodeId": "CODE", "agent": "aider"}),
            ("workspace", "CODING_AGENT_NO_WORKSPACE", {"nodeId": "CODE"}),
            ("max_level", "CODING_AGENT_MAX_LEVEL_INVALID", {"nodeId": "CODE", "level": "admin"}),
            ("time_limit_minutes", "AGENT_FLOW_SETTING_OUT_OF_RANGE",
             {"nodeId": "CODE", "setting": "time_limit_minutes", "min": "1", "max": "60"}),
        ], [(i["field"], i["code"], i["params"]) for i in issues if i["stepId"] == "CODE"])
        self.assertEqual("Node 'CODE': agent is claude-code, codex or opencode, not 'aider'.", issues[0]["message"])

        for minutes in ("0", "-5", '"30"', "12.5"):
            limit = coding_issues(GOOD_CODING.replace('"time_limit_minutes":30', f'"time_limit_minutes":{minutes}'))
            self.assertEqual(["AGENT_FLOW_SETTING_OUT_OF_RANGE"], [i["code"] for i in limit], minutes)
        self.assertEqual(["CODING_AGENT_UNKNOWN_AGENT", "CODING_AGENT_NO_WORKSPACE"], [i["code"] for i in coding_issues("{}")])

    def test_a_coding_agent_step_is_refused_inside_a_for_each_a_loop_and_a_parallel_step(self):
        code = {"CODE": ("CODING_AGENT", '{"agent":"claude-code","workspace":"repo","output_key":"fix"}')}

        for_each = [i for i in failure(validate_for_each, '{"items":[1,2],"steps":["A","CODE"],"saves":"answers"}',
                                       extra=code).issues if i["code"] == "CODING_AGENT_IN_FLOW_STEP"]
        self.assertEqual(1, len(for_each))
        self.assertEqual(("F", "config"), (for_each[0]["stepId"], for_each[0]["field"]))
        self.assertEqual("Node 'F': 'CODE' runs a coding agent; only steps outside a For each, Parallel or Loop step can.",
                         for_each[0]["message"])

        loop = failure(validate_loop, GOOD_LOOP.replace('"R"]', '"CODE"]'), extra=code).issues
        self.assertEqual([{"nodeId": "L", "stepId": "CODE"}],
                         [i["params"] for i in loop if i["code"] == "CODING_AGENT_IN_FLOW_STEP"])

        parallel = failure(validate_parallel, '{"branches":[["A"],["CODE"]],"join":["facts","fix"]}', extra=code).issues
        self.assertEqual([{"nodeId": "P", "stepId": "CODE", "branch": "2"}],
                         [i["params"] for i in parallel if i["code"] == "CODING_AGENT_IN_FLOW_STEP"])
        self.assertTrue(all(i["code"] not in ("AGENT_INNER_STEP_TYPE_INVALID", "AGENT_BRANCH_STEP_TYPE_INVALID")
                            for i in for_each + loop + parallel))


class Step:
    def __init__(self, step_id: str, node_type: str, config: str):
        self.id = step_id
        self.type = node_type
        self.config = config


def flow_check(steps, edges, entry=None, request_variables=False, tool_names=None, names=None, stored_configs=None,
               changed=None) -> dict:
    changed = changed if changed is not None else {s.id for s in steps}
    return agent_validation.check(
        node_ids=[s.id for s in steps], node_type_by_id={s.id: s.type for s in steps},
        entry_point=entry if entry is not None else steps[0].id, edges_json=edges, max_iterations=10, name=None,
        is_default=None, is_only_graph=False, node_patch_configs={s.id: s.config for s in steps if s.id in changed},
        node_configs={s.id: s.config for s in steps}, request_variables=request_variables, tool_names=tool_names,
        node_names=names or {}, stored_configs=stored_configs)


def chain(*ids) -> str:
    hops = list(ids) + ["__end__"]
    return '{"edges":[' + ",".join('{"from":"' + a + '","to":"' + b + '"}' for a, b in zip(hops, hops[1:])) + "]}"


def llm(step_id, out, template="{original_query}", extra="") -> Step:
    return Step(step_id, "QUERY_ANALYZER", '{"output_key":"' + out + '","input_template":"' + template + '"' + extra + "}")


def answer(step_id, template="{original_query}") -> Step:
    return Step(step_id, "RESPONSE_GENERATOR", '{"output_key":"generated_response","input_template":"' + template + '"}')


def flow_issue(step_id, field, message, code, /, **params) -> dict:
    """An issue as the apps get it: the English, and the code and params they translate it by."""
    return vi(step_id, field, message, None, code, params)


def route(step_id, *keys) -> Step:
    paths = ",".join('{"id":"p' + str(i) + '","key":"' + k + '","op":"is_not_empty"}' for i, k in enumerate(keys))
    return Step(step_id, "ROUTE", '{"paths":[' + paths + "]}")


def rules(source, *routes) -> str:
    return ('{"from":"' + source + '","condition_type":"rules","routes":{' +
            ",".join('"' + label + '":"' + target + '"' for label, target in routes) + "}}")


FLOW_ROUTE_NAMES = {"R": "Check the verdict"}


def coding(step_id, template="{plan}", extra="") -> Step:
    return Step(step_id, "CODING_AGENT",
                '{"agent":"claude-code","workspace":"repo","input_template":"' + template + '"' + extra + "}")


CLAIM_COMPARISON = [
    Step("Vendors", "FOR_EACH", '{"items":[{"vendor":"openai","model":"gpt-5.4-nano"},{"vendor":"xai","model":"grok-4.3"}],'
                                '"steps":["Answer"],"saves":"answers"}'),
    Step("Answer", "QUERY_ANALYZER", '''{"input_template":"Question: {original_query}","vendor":"{item.vendor}","model_override":"{item.model}",
            "output":[{"key":"answer","label":"Answer","type":"text"},{"key":"claims","label":"Claims","type":"list","fields":[{"key":"text","label":"Claim","type":"text"}]}]}'''),
    Step("Extract", "QUERY_ANALYZER", '{"input_template":"{answers}","output":[{"key":"atomic","label":"Atomic claims",'
                                      '"type":"list","fields":[{"key":"text","label":"Claim","type":"text"}]}]}'),
    Step("Align", "QUERY_ANALYZER", '''{"input_template":"{atomic}","tools":["similarity"],"output":[{"key":"matrix","label":"Agreement","type":"text"},
            {"key":"disputed","label":"Disputed claims","type":"list","fields":[{"key":"text","label":"Claim","type":"text"}]}]}'''),
    Step("Claims", "FOR_EACH", '{"itemsFrom":"disputed","steps":["Check"],"saves":"evidence","maxParallel":3}'),
    Step("Check", "QUERY_ANALYZER", '''{"input_template":"{item.text}","tools":["web_search"],"maxWebSearches":3,
            "output":[{"key":"verdict","label":"Verdict","type":"choice","choices":["supported","contradicted","no evidence"]}]}'''),
    Step("Report", "RESPONSE_GENERATOR", '{"output_key":"generated_response","input_template":"{matrix} {evidence}"}'),
]


class GraphDataFlowTest(unittest.TestCase):
    """Rules 18-21 and readableKeys: every issue at once, on its step and field."""

    # ── Rule 18: an answer on every path to End ──────────────────────────────

    def test_a_step_writes_its_output_name_else_its_fields_keys_else_its_types_default_from_the_shared_file(self):
        def obj(text):
            return agent_validation._parse(text)

        self.assertEqual(agent_validation.ANSWER, agent_validation.output_key_of("GENERATION", obj('{"input_template":"{original_query}"}')))
        self.assertEqual(agent_validation.ANSWER, agent_validation.output_key_of("GENERATION", obj('{"output_key":"  "}')))
        self.assertEqual("draft", agent_validation.output_key_of("GENERATION", obj('{"output_key":"draft"}')))
        self.assertIsNone(agent_validation.output_key_of("GENERATION", obj('{"output":[{"key":"a","label":"A","type":"text"}]}')))
        self.assertIsNone(agent_validation.output_key_of("QUERY_ANALYZER", obj("{}")))
        self.assertTrue(agent_validation.writes_answer("GENERATION", None))
        self.assertFalse(agent_validation.writes_answer("RESPONSE_GENERATOR", obj("{}")))

    def test_every_path_to_end_writing_the_answer_passes(self):
        self.assertEqual([], flow_check([llm("A", "notes"), answer("B", "{notes}")], chain("A", "B"))["issues"])

    def test_a_path_to_end_with_no_answer_is_an_issue_on_the_step_that_ends_it(self):
        steps = [llm("A", "mood"), answer("B"), llm("C", "notes")]
        edges = '''{"edges":[{"from":"B","to":"__end__"},{"from":"C","to":"__end__"}],
            "conditional_edges":[{"from":"A","condition_key":"mood","condition_type":"value","routes":{"happy":"B","__default__":"C"}}]}'''
        self.assertEqual([flow_issue("C", None, "Step 'C' ends the run on a path where no step writes the answer.",
                                     "AGENT_STEP_ENDS_WITHOUT_ANSWER", stepId="C")], flow_check(steps, edges)["issues"])

    # ── Rule 19: Parallel branches write different keys ──────────────────────

    def test_branches_writing_different_keys_pass_the_same_key_is_an_issue(self):
        def parallel(b_key):
            return flow_check([Step("P", "PARALLEL", '{"branches":[["A"],["B"]],"join":["facts","' + b_key + '"]}'),
                               llm("A", "facts"), llm("B", b_key), answer("Z", "{facts}")], chain("P", "Z"))["issues"]

        self.assertEqual([], parallel("tips"))
        self.assertEqual([flow_issue("P", "branches", "Step 'P': branches 1 and 2 both write 'facts'; each branch writes its own keys.",
                                     "AGENT_BRANCHES_WRITE_SAME_KEY", stepId="P", first="1", second="2", key="facts")],
                         parallel("facts"))

    # ── Rule 20: reads ───────────────────────────────────────────────────────

    def test_reading_a_key_written_on_every_path_passes_on_only_one_path_is_an_issue(self):
        def graph(c_writes):
            return flow_check(
                [llm("A", "mood"), llm("B", "notes"), llm("C", c_writes), answer("Z", "{notes}")],
                '''{"edges":[{"from":"B","to":"Z"},{"from":"C","to":"Z"},{"from":"Z","to":"__end__"}],
               "conditional_edges":[{"from":"A","condition_key":"mood","condition_type":"value","routes":{"happy":"B","__default__":"C"}}]}''',
            )["issues"]

        self.assertEqual([], graph("notes"))
        self.assertEqual([flow_issue("Z", "input_template", "Step 'Z' reads 'notes' before every path to it has written it.",
                                     "AGENT_STEP_READS_BEFORE_WRITTEN", stepId="Z", key="notes")], graph("other"))

    def test_reading_a_key_no_step_writes_is_an_issue_unless_the_agent_runs_for_a_request_type(self):
        steps = [llm("A", "notes"), answer("Report", "{notes} {verdicts}")]
        self.assertEqual([flow_issue("Report", "input_template", "Step 'Report' reads 'verdicts', which no step writes.",
                                     "AGENT_STEP_READS_UNWRITTEN", stepId="Report", key="verdicts")],
                         flow_check(steps, chain("A", "Report"))["issues"])
        self.assertEqual([], flow_check(steps, chain("A", "Report"), request_variables=True)["issues"])

    def test_optional_sections_request_variables_and_run_values_need_no_writer_before_the_step(self):
        steps = [
            llm("Revise", "draft", "Draft: {original_query}{?issues} Issues: {issues}{/issues} {{tone}} {current_date}"),
            llm("Critique", "issues", "{draft}"),
            answer("Z", "{draft}"),
        ]
        self.assertEqual([], flow_check(steps, chain("Revise", "Critique", "Z"))["issues"])

    def test_item_is_only_for_steps_inside_a_for_each_step(self):
        outside = flow_check([llm("A", "x", "{item.vendor}", ',"model_override":"{item.model}"'), answer("Z", "{x}")],
                             chain("A", "Z"))["issues"]
        self.assertEqual([
            flow_issue("A", "input_template", "Step 'A' reads {item.vendor}, but {item…} is only for steps inside a For each step.",
                       "AGENT_STEP_READS_ITEM_OUTSIDE_FOR_EACH", stepId="A", placeholder="{item.vendor}"),
            flow_issue("A", "model_override", "Step 'A' uses {item…} in model_override, but {item…} is only for steps inside a For each step.",
                       "AGENT_STEP_USES_ITEM_OUTSIDE_FOR_EACH", stepId="A", field="model_override"),
        ], outside)

        inside = flow_check([
            Step("F", "FOR_EACH", '{"items":[{"vendor":"openai","model":"gpt-5.4-nano"}],"steps":["A"],"saves":"answers"}'),
            llm("A", "x", "{item.vendor}", ',"model_override":"{item.model}"'), answer("Z", "{answers}")],
            chain("F", "Z"))["issues"]
        self.assertEqual([], inside)

    def test_a_loop_exit_and_a_route_read_keys_too(self):
        issues = flow_check([
            Step("L", "LOOP", '{"steps":["C"],"exit":{"key":"approved","type":"bool"},"maxPasses":3}'),
            llm("C", "verdict"), answer("Z", "{verdict}")], chain("L", "Z"))["issues"]
        self.assertEqual(["Step 'L' exits on 'approved', which none of its steps writes."], [i["message"] for i in issues])

    # ── Route steps ──────────────────────────────────────────────────────────

    def test_a_route_steps_keys_written_before_it_pass_and_it_reads_everything_written_before_it(self):
        steps = [llm("A", "verdict"), route("R", "verdict", "verdict.score", "original_query"), answer("Y"),
                 answer("Z", "{verdict}")]
        edges = ('{"edges":[{"from":"A","to":"R"},{"from":"Y","to":"__end__"},{"from":"Z","to":"__end__"}],\n'
                 '"conditional_edges":[' + rules("R", ("p0", "Z"), ("p1", "Z"), ("p2", "Y"), ("__default__", "Y")) + "]}")
        result = flow_check(steps, edges, names=FLOW_ROUTE_NAMES)
        self.assertEqual([], result["issues"])
        self.assertTrue(any(k["key"] == "verdict" and k["sourceStepId"] == "A" for k in result["readableKeys"]["R"]))
        self.assertTrue(any(k["key"] == "verdict" for k in result["readableKeys"]["Z"]))

    def test_a_route_step_checking_a_key_no_step_writes_is_an_issue_naming_the_route_unless_the_agent_runs_for_a_request_type(self):
        steps = [llm("A", "notes"), route("R", "verdict.score"), answer("Y"), answer("Z")]
        edges = ('{"edges":[{"from":"A","to":"R"},{"from":"Y","to":"__end__"},{"from":"Z","to":"__end__"}],\n'
                 '"conditional_edges":[' + rules("R", ("p0", "Z"), ("__default__", "Y")) + "]}")
        self.assertEqual([flow_issue("R", "config", "Route “Check the verdict” checks “verdict”, which no step writes.",
                                     "AGENT_ROUTE_READS_UNWRITTEN", name="Check the verdict", key="verdict")],
                         flow_check(steps, edges, names=FLOW_ROUTE_NAMES)["issues"])
        self.assertEqual([], flow_check(steps, edges, request_variables=True, names=FLOW_ROUTE_NAMES)["issues"])

    def test_a_route_step_checking_a_key_written_on_one_path_only_is_an_issue(self):
        steps = [llm("A", "mood"), llm("B", "verdict"), llm("C", "other"), route("R", "verdict"), answer("Y"), answer("Z")]
        edges = ('{"edges":[{"from":"B","to":"R"},{"from":"C","to":"R"},{"from":"Y","to":"__end__"},{"from":"Z","to":"__end__"}],\n'
                 '"conditional_edges":[{"from":"A","condition_key":"mood","condition_type":"value",'
                 '"routes":{"happy":"B","__default__":"C"}},\n' + rules("R", ("p0", "Z"), ("__default__", "Y")) + "]}")
        self.assertEqual([flow_issue("R", "config", "Route “Check the verdict” checks “verdict” before every path to it has written it.",
                                     "AGENT_ROUTE_READS_BEFORE_WRITTEN", name="Check the verdict", key="verdict")],
                         flow_check(steps, edges, names=FLOW_ROUTE_NAMES)["issues"])

    def test_a_route_steps_path_to_end_needs_the_answer_written_before_it(self):
        steps = [llm("A", "verdict"), route("R", "verdict"), answer("Z")]
        edges = ('{"edges":[{"from":"A","to":"R"},{"from":"Z","to":"__end__"}],\n'
                 '"conditional_edges":[' + rules("R", ("p0", "Z"), ("__default__", "__end__")) + "]}")
        self.assertEqual([flow_issue("R", None, "Step 'R' ends the run on a path where no step writes the answer.",
                                     "AGENT_STEP_ENDS_WITHOUT_ANSWER", stepId="R")], flow_check(steps, edges)["issues"])

    # ── Rule 21: tools exist ─────────────────────────────────────────────────

    def test_a_tool_that_isnt_built_in_or_the_owners_own_is_a_warning_not_an_issue(self):
        steps = [llm("A", "notes", extra=',"tools":["web_search","my_crm","nope"]'), answer("Z", "{notes}")]
        result = flow_check(steps, chain("A", "Z"), tool_names={"web_search", "my_crm"})
        self.assertEqual([], result["issues"])
        self.assertEqual([flow_issue("A", "tools", "Step 'A' lists tool 'nope', which doesn't exist.",
                                     "AGENT_STEP_TOOL_UNKNOWN", stepId="A", tool="nope")], result["warnings"])

    def test_on_a_save_a_tool_a_step_lists_anew_must_exist(self):
        steps = [llm("A", "notes", extra=',"tools":["web_search","my_crm","nope"]'), answer("Z", "{notes}")]
        stored = {"A": '{"output_key":"notes","tools":["web_search"]}'}
        result = flow_check(steps, chain("A", "Z"), tool_names={"web_search", "my_crm"}, stored_configs=stored)
        self.assertEqual([flow_issue("A", "tools", "Step 'A' lists tool 'nope', which doesn't exist.",
                                     "AGENT_STEP_TOOL_UNKNOWN", stepId="A", tool="nope")], result["issues"])
        self.assertEqual([], result["warnings"])
        self.assertEqual(["nope"], [(i["params"] or {}).get("tool") for i in flow_check(
            steps, chain("A", "Z"), tool_names={"web_search", "my_crm"}, stored_configs={})["issues"]])

    def test_on_a_save_a_tool_the_step_already_listed_and_the_owner_has_since_lost_is_a_warning(self):
        steps = [llm("A", "notes", template="{original_query}!", extra=',"tools":["web_search","gone"]'),
                 llm("B", "more", extra=',"tools":["gone"]'), answer("Z", "{notes}{more}")]
        stored = {"A": '{"output_key":"notes","tools":["gone"]}', "B": '{"output_key":"more","tools":["gone"]}'}
        result = flow_check(steps, chain("A", "B", "Z"), tool_names={"web_search"}, stored_configs=stored, changed={"A"})
        self.assertEqual([], result["issues"])
        self.assertEqual(["A", "B"], [w["stepId"] for w in result["warnings"]])

    def test_a_stored_step_of_a_removed_type_is_a_warning_and_reads_as_an_llm_step(self):
        result = flow_check([Step("A", "WEB_SEARCH", '{"output_key":"notes"}'), answer("Z", "{notes}")], chain("A", "Z"))
        self.assertEqual([], result["issues"])
        self.assertEqual(["A"], [w["stepId"] for w in result["warnings"]])
        self.assertTrue(any(k["key"] == "notes" and k["sourceStepId"] == "A" for k in result["readableKeys"]["Z"]))

    # ── Coding agent steps ───────────────────────────────────────────────────

    def test_a_coding_agent_steps_response_is_readable_after_it_under_its_name_or_coding_result(self):
        by_default = flow_check([llm("A", "plan"), coding("C"), answer("Z", "{coding_result}")], chain("A", "C", "Z"))
        self.assertEqual([], by_default["issues"])
        self.assertTrue(any(k["key"] == "coding_result" and k["sourceStepId"] == "C" and k["sourceType"] == "CODING_AGENT"
                            and k["label"] == "Coding agent's answer" for k in by_default["readableKeys"]["Z"]))

        named = flow_check([llm("A", "plan"), coding("C", extra=',"output_key":"fix_summary"'), answer("Z", "{fix_summary}")],
                           chain("A", "C", "Z"))
        self.assertEqual([], named["issues"])
        self.assertTrue(all(k["key"] != "coding_result" for k in named["readableKeys"]["Z"]))

    def test_a_coding_agent_steps_prompt_reads_only_keys_written_before_it(self):
        result = flow_check([llm("A", "plan"), coding("C", "{plan} {review}"), answer("Z", "{coding_result}")],
                            chain("A", "C", "Z"))
        self.assertEqual([("C", "input_template")], [(i["stepId"], i["field"]) for i in result["issues"]])
        self.assertEqual("AGENT_STEP_READS_UNWRITTEN", result["issues"][0]["code"])
        self.assertEqual("review", result["issues"][0]["params"]["key"])

    # ── Every issue at once ──────────────────────────────────────────────────

    def test_a_graph_with_three_problems_returns_all_three_issues(self):
        issues = flow_check([llm("A", "notes", extra=',"temperature":3'), llm("B", "summary", "{verdicts}")],
                            chain("A", "B"))["issues"]
        self.assertEqual(3, len(issues), issues)
        self.assertEqual([("A", "config"), ("B", "input_template"), ("B", None)], [(i["stepId"], i["field"]) for i in issues])
        self.assertIn("temperature must be a number from 0 to 2", issues[0]["message"])
        self.assertIn("reads 'verdicts', which no step writes", issues[1]["message"])
        self.assertIn("no step writes the answer", issues[2]["message"])

    def test_saving_an_agent_with_problems_throws_every_issue(self):
        e = failure(agent_validation.validate_agent_update,
                    node_ids=["A", "B"], node_type_by_id={"A": "QUERY_ANALYZER", "B": "QUERY_ANALYZER"},
                    entry_point="A", edges_json=chain("A", "B"), max_iterations=10, name=None, is_default=None,
                    is_only_graph=False,
                    node_patch_configs={"A": '{"output_key":"notes","temperature":3}',
                                        "B": '{"output_key":"x","input_template":"{verdicts}"}'})
        self.assertEqual(3, len(e.issues))

    # ── The claim comparison ─────────────────────────────────────────────────

    def test_claim_comparison_is_valid_and_each_step_reads_only_what_came_before_it(self):
        result = flow_check(CLAIM_COMPARISON, chain("Vendors", "Extract", "Align", "Claims", "Report"),
                            tool_names={"web_search", "similarity"})
        self.assertEqual([], result["issues"])
        answer_keys = {k["key"]: k for k in result["readableKeys"]["Answer"]}
        self.assertEqual("Prompt", answer_keys["original_query"]["label"])
        self.assertEqual(["vendor", "model"], answer_keys["item"]["fields"])
        check_item = [k for k in result["readableKeys"]["Check"] if k["key"] == "item"]
        self.assertEqual(1, len(check_item))
        self.assertEqual(["text"], check_item[0]["fields"])
        report_keys = [k["key"] for k in result["readableKeys"]["Report"]]
        self.assertTrue("matrix" in report_keys and "evidence" in report_keys, report_keys)
        self.assertNotIn("verdict", report_keys)
        self.assertNotIn("item", report_keys)
        matrix = [k for k in result["readableKeys"]["Report"] if k["key"] == "matrix"]
        self.assertEqual(1, len(matrix))
        self.assertEqual(("Agreement", "Align", "QUERY_ANALYZER"),
                         (matrix[0]["label"], matrix[0]["sourceStepId"], matrix[0]["sourceType"]))

    def test_report_reading_verdicts_names_report_and_the_key(self):
        broken = [Step("Report", "RESPONSE_GENERATOR", '{"output_key":"generated_response","input_template":"{matrix} {verdicts}"}')
                  if s.id == "Report" else s for s in CLAIM_COMPARISON]
        self.assertEqual([flow_issue("Report", "input_template", "Step 'Report' reads 'verdicts', which no step writes.",
                                     "AGENT_STEP_READS_UNWRITTEN", stepId="Report", key="verdicts")],
                         flow_check(broken, chain("Vendors", "Extract", "Align", "Claims", "Report"))["issues"])



APPROVAL_NAMES = {"M": "Memory", "D": "Draft", "E": "Polish", "A": "Approval", "S": "Send", "N": "Decline"}
GOOD_ROUTES = '{"approved":"S","changes":"D","not_approved":"N"}'


def approval_edge(routes: str, source: str = "A") -> str:
    return '{"from":"' + source + '","condition_type":"approval","routes":' + routes + "}"


def check_approval(approval='{"show":"D","question":"Send this email?","send_back":"D","max_rounds":3}',
                   conditional=None, plain=None,
                   send='{"output_key":"sent","input_template":"Send exactly: {approved}"}') -> dict:
    """Memory -> Draft -> Polish -> Approval; Approved goes to Send, Not approved to Decline."""
    conditional = conditional if conditional is not None else [approval_edge(GOOD_ROUTES)]
    edges = ['{"from":"M","to":"D"}', '{"from":"D","to":"E"}', '{"from":"E","to":"A"}',
             '{"from":"S","to":"__end__"}', '{"from":"N","to":"__end__"}'] + (plain or [])
    return agent_validation.check(
        node_ids=["M", "D", "E", "A", "S", "N"],
        node_type_by_id={"M": "MEMORY", "D": "GENERATION", "E": "GENERATION", "A": "APPROVAL", "S": "GENERATION",
                         "N": "GENERATION"},
        entry_point="M",
        edges_json='{"edges":[' + ",".join(edges) + '],\n            "conditional_edges":[' + ",".join(conditional) + "]}",
        max_iterations=10, name=None, is_default=None, is_only_graph=False, node_patch_configs={},
        node_configs={
            "M": "{}",
            "D": '{"output_key":"generated_response","input_template":"{original_query}"}',
            "E": '{"output_key":"polished","input_template":"{generated_response}"}',
            "A": approval,
            "S": send,
            "N": '{"output_key":"declined","input_template":"{approval.note}"}',
        },
        node_names=APPROVAL_NAMES)


def codes(result: dict) -> list:
    return [i["code"] for i in result["issues"]]


class ApprovalStepValidationTest(unittest.TestCase):
    """Rule 24 (the proxy's ApprovalStepValidationTest)."""

    def test_the_editors_empty_condition_key_on_an_approval_route_is_no_routing_value_to_check(self):
        result = check_approval(conditional=[
            '{"from":"A","condition_key":"","condition_type":"approval","routes":' + GOOD_ROUTES + "}"])
        self.assertEqual([], result["issues"])

    def test_an_approval_step_that_sends_back_to_the_step_it_shows_is_accepted_and_later_steps_read_what_it_saves(self):
        result = check_approval()
        self.assertEqual([], result["issues"])
        self.assertTrue(any(k["key"] == "approved" for k in result["readableKeys"]["S"]))
        self.assertTrue(any(k["key"] == "approval" for k in result["readableKeys"]["N"]))

    def test_without_send_back_it_needs_no_ask_for_changes_route_and_may_show_a_step_before_the_one_just_ahead(self):
        result = check_approval(approval='{"show":"D"}', conditional=[approval_edge('{"approved":"S","not_approved":"N"}')])
        self.assertEqual([], result["issues"])

    def test_it_must_show_an_earlier_step_that_gives_a_response(self):
        self.assertEqual(["AGENT_APPROVAL_SHOW_MISSING"], codes(check_approval(approval='{"send_back":"D"}')))
        self.assertEqual(["AGENT_APPROVAL_SHOW_NOT_EARLIER"], codes(check_approval(
            approval='{"show":"S"}', conditional=[approval_edge('{"approved":"S","not_approved":"N"}')])))
        self.assertEqual(["AGENT_APPROVAL_SHOW_NO_RESPONSE"], codes(check_approval(
            approval='{"show":"M"}', conditional=[approval_edge('{"approved":"S","not_approved":"N"}')])))

    def test_it_can_only_send_back_to_an_llm_step_at_or_before_the_step_it_shows(self):
        for send_back in ("M", "E", "S"):
            result = check_approval(approval='{"show":"D","send_back":"' + send_back + '"}',
                                    conditional=[approval_edge('{"approved":"S","changes":"' + send_back + '","not_approved":"N"}')])
            self.assertIn("AGENT_APPROVAL_SEND_BACK_INVALID", codes(result), send_back)

    def test_ask_for_changes_goes_to_its_send_back_step_and_only_when_it_has_one(self):
        self.assertEqual(["AGENT_APPROVAL_CHANGES_ROUTE_MISMATCH"], codes(check_approval(
            conditional=[approval_edge('{"approved":"S","changes":"M","not_approved":"N"}')])))
        self.assertEqual(["AGENT_APPROVAL_CHANGES_ROUTE_MISMATCH"], codes(check_approval(
            conditional=[approval_edge('{"approved":"S","not_approved":"N"}')])))
        self.assertEqual(["AGENT_APPROVAL_CHANGES_ROUTE_MISMATCH"], codes(check_approval(approval='{"show":"D"}')))

    def test_it_leads_on_only_through_its_approval_routes(self):
        self.assertIn("AGENT_APPROVAL_EDGES_INVALID", codes(check_approval(
            conditional=[approval_edge('{"approved":"S","changes":"D"}')])))
        self.assertEqual(["AGENT_APPROVAL_EDGES_INVALID"], codes(check_approval(
            conditional=[approval_edge('{"approved":"S","changes":"D","not_approved":"N","maybe":"N"}')])))
        self.assertIn("AGENT_APPROVAL_EDGES_INVALID", codes(check_approval(plain=['{"from":"A","to":"S"}'])))
        self.assertIn("AGENT_APPROVAL_EDGES_INVALID", codes(check_approval(conditional=[], plain=['{"from":"A","to":"S"}'])))

    def test_rounds_are_a_whole_number_from_1_to_5(self):
        for rounds in ("0", "6", '"3"', "2.5"):
            result = check_approval(approval='{"show":"D","send_back":"D","max_rounds":' + rounds + "}")
            self.assertEqual(["AGENT_APPROVAL_ROUNDS_INVALID"], codes(result), rounds)
        for rounds in ("1", "5"):
            self.assertEqual([], check_approval(approval='{"show":"D","send_back":"D","max_rounds":' + rounds + "}")["issues"])

    def test_the_send_back_route_is_the_only_backward_link_allowed(self):
        self.assertIn("AGENT_GRAPH_HAS_CYCLE", codes(check_approval(plain=['{"from":"S","to":"D"}'])))

    def test_only_an_approval_step_routes_on_an_approval(self):
        result = check_approval(conditional=[approval_edge(GOOD_ROUTES), approval_edge('{"approved":"A","not_approved":"N"}', "M")],
                                plain=[])
        self.assertIn("AGENT_APPROVAL_EDGE_NOT_FROM_APPROVAL", codes(result))

    def test_an_approval_step_cant_go_inside_a_loop(self):
        e = failure(agent_validation.validate_agent_update,
                    node_ids=["L", "C", "A", "Z"],
                    node_type_by_id={"L": "LOOP", "C": "GENERATION", "A": "APPROVAL", "Z": "RESPONSE_GENERATOR"},
                    entry_point="L", edges_json='{"edges":[{"from":"L","to":"Z"},{"from":"Z","to":"__end__"}]}',
                    max_iterations=10, name=None, is_default=None, is_only_graph=False, node_patch_configs={},
                    node_configs={
                        "L": '{"steps":["C","A"],"exit":{"key":"verdict","type":"value","value":"approved"},"maxPasses":3}',
                        "C": '{"output_key":"verdict"}',
                        "A": '{"show":"C"}',
                        "Z": '{"output_key":"generated_response"}',
                    })
        self.assertIn("can't go inside For each, Parallel or Loop", str(e))


def check_ask_before(agent: str, tools: str = '{"tools":["web_search"]}', loop_steps=None) -> list:
    configs = {"G": agent, "T": tools}
    if loop_steps is not None:
        configs["L"] = loop_steps
    tool_loop = ('{"edges":[{"from":"T","to":"G"}],"conditional_edges":[{"from":"G","condition_type":"tool_route",\n'
                 '"routes":{"builtin":"T","caller":"__end__","none":"__end__"}}]}')
    result = agent_validation.check(
        node_ids=["G", "T"] + (["L"] if loop_steps is not None else []),
        node_type_by_id={"G": "RESPONSE_GENERATOR", "T": "TOOL_EXECUTOR", "L": "LOOP"},
        entry_point="L" if loop_steps is not None else "G",
        edges_json='{"edges":[{"from":"L","to":"__end__"}],"conditional_edges":[]}' if loop_steps is not None else tool_loop,
        max_iterations=10, name=None, is_default=None, is_only_graph=False, node_patch_configs={}, node_configs=configs,
        node_names={"G": "Agent", "T": "Tools", "L": "Review loop"})
    return [(i["stepId"], i["code"]) for i in result["issues"] if (i["code"] or "").startswith("AGENT_ASK_BEFORE")]


class AskBeforeValidationTest(unittest.TestCase):
    """Rule 25 (the proxy's AskBeforeValidationTest)."""

    def test_a_tools_step_or_an_llm_step_with_its_own_list_may_flag_its_tools(self):
        self.assertEqual([], check_ask_before('{"output_key":"generated_response"}',
                                              tools='{"tools":["web_search","generate_pdf"],"ask_before":["web_search"]}'))
        self.assertEqual([], check_ask_before(
            '{"output_key":"generated_response","tools":["web_search","ask_user"],"ask_before":["web_search"]}'))
        self.assertEqual([], check_ask_before('{"output_key":"generated_response"}', tools='{"ask_before":["web_search"]}'),
                         "a Tools step without a list can call any built-in")

    def test_it_names_only_the_steps_own_tools_never_ask_user(self):
        self.assertEqual([("T", "AGENT_ASK_BEFORE_NOT_LISTED")], check_ask_before(
            '{"output_key":"generated_response"}', tools='{"tools":["web_search"],"ask_before":["generate_pdf"]}'))
        self.assertEqual([("G", "AGENT_ASK_BEFORE_NOT_ALLOWED")], check_ask_before(
            '{"output_key":"generated_response","tools":["ask_user"],"ask_before":["ask_user"]}'))
        self.assertEqual([("G", "AGENT_ASK_BEFORE_INVALID")], check_ask_before(
            '{"output_key":"generated_response","tools":["web_search"],"ask_before":"web_search"}'))
        self.assertEqual([("G", "AGENT_ASK_BEFORE_INVALID")], check_ask_before(
            '{"output_key":"generated_response","tools":["web_search"],"ask_before":["web_search",3]}'))

    def test_a_step_inside_a_flow_step_cant_flag_a_tool(self):
        issues = check_ask_before('{"output_key":"generated_response","tools":["web_search"],"ask_before":["web_search"]}',
                                  loop_steps='{"steps":["G"],"exit":{"key":"verdict","type":"value","value":"approved"},'
                                             '"maxPasses":3}')
        self.assertEqual([("G", "AGENT_ASK_BEFORE_IN_FLOW_STEP")], issues)

class AnswerShapesTest(unittest.TestCase):
    """AgentValidationResponse and AgentValidationErrorResponse, key for key."""

    def test_the_response_and_the_error_body(self):
        result = flow_check([llm("A", "notes", extra=',"temperature":3'), llm("B", "summary", "{verdicts}")], chain("A", "B"))
        self.assertEqual(["valid", "issues", "readableKeys", "warnings"], list(agent_validation.response(result)))
        self.assertFalse(agent_validation.response(result)["valid"])
        body = agent_validation.error_body(result["issues"])
        self.assertEqual({"error": "Node 'A': temperature must be a number from 0 to 2 (got 3).", "issues": result["issues"],
                          "code": "AGENT_NODE_TEMPERATURE_INVALID", "params": {"nodeId": "A", "value": "3"}}, body)
        self.assertEqual(["stepId", "field", "message", "line", "code", "params"], list(result["issues"][0]))

    def test_a_malformed_edges_blob_escapes_as_the_proxy_lets_it(self):
        with self.assertRaises(agent_validation.Malformed) as caught:
            flow_check([Step("A", "APPROVAL", "{}")], '{"edges":"x"}')
        self.assertEqual("Element class kotlinx.serialization.json.JsonLiteral is not a JsonArray", caught.exception.message)

    def test_an_uncoded_failure_names_its_step_when_its_text_does(self):
        edges = ('{"edges":[{"from":"B","to":"__end__"},{"from":"C","to":"__end__"}],'
                 '"conditional_edges":[{"from":"A","condition_key":["k"],"routes":{"true":"B","false":"C"}}]}')
        issues = flow_check([llm("A", "k"), answer("B"), answer("C")], edges)["issues"]
        self.assertEqual([vi("A", "edges", "Element class kotlinx.serialization.json.JsonArray is not a JsonPrimitive")], issues)
        e = failure(validate_parallel, '{"branches":[["A"],["A"]],"join":["facts"]}')
        self.assertEqual(["A"], [i["stepId"] for i in e.issues if i["code"] == "AGENT_STEP_IN_TWO_BRANCHES"])


class KotlinxJsonTest(unittest.TestCase):
    """JSON read as kotlinx reads it; the expected values are what kotlinx 1.7.3 returned on the JVM."""

    def test_primitives_keep_their_text_and_read_as_numbers_the_kotlinx_way(self):
        parsed = agent_validation._parse('{"a":5,"b":"5","c":2.0,"d":1e2,"e":true,"f":null,"g":-0,"h":3000000000,'
                                         '"i":1E1,"l":0.1,"m":1.5e0,"n":-1e-0,"o":foo,"p":NaN,"q":+1,"r":01,"s":1.,"t":.5}')
        ints = {k: agent_validation._int_or_null(v) for k, v in parsed.items()}
        self.assertEqual({"a": 5, "b": None, "c": None, "d": 100, "e": None, "f": None, "g": 0, "h": None, "i": 10, "l": None,
                          "m": None, "n": -1, "o": None, "p": None, "q": None, "r": 1, "s": None, "t": None}, ints)
        doubles = {k: agent_validation._double_or_null(v) for k, v in parsed.items() if k not in ("p",)}
        self.assertEqual({"a": 5.0, "b": None, "c": 2.0, "d": 100.0, "e": None, "f": None, "g": -0.0, "h": 3e9, "i": 10.0,
                          "l": 0.1, "m": 1.5, "n": -1.0, "o": None, "q": 1.0, "r": 1.0, "s": 1.0, "t": 0.5}, doubles)
        self.assertTrue(agent_validation._double_or_null(parsed["p"]) != agent_validation._double_or_null(parsed["p"]))
        self.assertEqual("2.0", agent_validation._json_text(parsed["c"]))
        self.assertEqual('{"a":"x\\ttab","b":[1e2,null]}', agent_validation._json_text(
            agent_validation._parse('{"a":"x\ttab","b":[1e2,null]}')))
        self.assertEqual({"a": agent_validation.Lit("2"), "b": agent_validation.Lit("3")},
                         agent_validation._parse('{"a":1,"a":2,"b":3}'))

    def test_what_kotlinx_refuses(self):
        for text in ('{"a":1,}', "[1,2,]", "// c", "{'a':1}", '{"a":1} x', '{"a":"\\x"}', ""):
            with self.assertRaises(agent_validation._Failure, msg=text):
                agent_validation._parse(text)


def _kotlin_strings(text: str, i: int):
    """The Kotlin string literals joined by + from text[i]: (value, index after)."""
    out = []
    escapes = {'"': '"', "\\": "\\", "n": "\n", "t": "\t", "r": "\r", "$": "$", "'": "'", "b": "\b"}
    while True:
        while text[i] in " \t\r\n+":
            i += 1
        if text[i] != '"':
            return "".join(out), i
        i += 1
        while text[i] != '"':
            if text[i] == "\\":
                if text[i + 1] == "u":
                    out.append(chr(int(text[i + 2:i + 6], 16)))
                    i += 6
                else:
                    out.append(escapes[text[i + 1]])
                    i += 2
                continue
            out.append(text[i])
            i += 1
        i += 1


def _kotlin_enum(path: pathlib.Path):
    """A ServerMessage enum's entries {code: english} and literals {code: {key: value}}."""
    text = path.read_text(encoding="utf-8")
    body = text[text.index(") : ServerMessage {") + len(") : ServerMessage {"):]
    entries, literals = {}, {}
    for m in re.finditer(r"^\s*([A-Z][A-Z0-9_]*)\(", body, re.M):
        entries[m.group(1)], i = _kotlin_strings(body, m.end())
        rest = body[i:body.index("\n", i)]
        pairs = dict(re.findall(r'"([^"]*)"\s+to\s+"([^"]*)"', rest))
        if pairs:
            literals[m.group(1)] = pairs
    return entries, literals


@unittest.skipUnless(KOTLIN_MESSAGES.is_dir(), "the proxy's sources aren't packaged with the engine")
class MessageCatalogTest(unittest.TestCase):
    """agent_messages.CATALOG is the proxy's English, byte for byte."""

    def test_the_catalog_is_the_kotlin_enums(self):
        catalog, literals = {}, {}
        for name in ENUMS:
            entries, lits = _kotlin_enum(KOTLIN_MESSAGES / f"{name}.kt")
            self.assertTrue(entries, name)
            catalog.update(entries)
            literals.update(lits)
        self.assertEqual(catalog, agent_messages.CATALOG)
        self.assertEqual(literals, agent_messages.LITERALS)

    def test_english_fills_params_literals_first_and_issue_carries_them(self):
        self.assertEqual("Node 'P' branch 2 names unknown step 'X'.",
                         agent_messages.english("AGENT_BRANCH_STEP_UNKNOWN", {"nodeId": "P", "branch": 2, "stepId": "X"}))
        self.assertEqual(vi("S", "x", "Agent name must not be blank.", None, "AGENT_RENAME_BLANK", None),
                         agent_messages.issue("S", "x", "AGENT_RENAME_BLANK"))
        self.assertEqual(vi(None, "f", "Invalid request"), agent_messages.plain_issue(None, "f", None))
        self.assertEqual("null", agent_messages.kt_str(None))


if __name__ == "__main__":
    unittest.main()
