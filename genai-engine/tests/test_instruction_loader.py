"""
Unit tests for graph.instruction_loader — instruction references resolved to
prompt text. Rows are immutable and a Commit adds the next version (UA-216).

Pinned here:

  * a pinned (id, version) is read from DDB once, then served from cache
  * "latest" reads the newest version number on every call, strongly
    consistent and without the text, so the run right after a Commit uses
    the new version; an unchanged instruction's text comes from the cache
  * a failed version read serves the last version read
  * both caches stay bounded no matter how many instructions are touched
  * resolution failures return None, never raise into the caller
  * only an instruction the run's customer may use resolves (F-13): its own,
    a System one, or one shared with them directly or publicly and not across
    a block; the cache never skips that check
"""
import copy
import unittest
from unittest.mock import MagicMock, patch

from graph import instruction_loader
from graph.instruction_loader import get_instruction_text, invalidate_instruction_cache


CUSTOMER = "cust-1"


def _ddb(get_item_content=None, query_content=None):
    table = MagicMock()
    table.get_item.return_value = {
        "Item": {"instructions": get_item_content, "creator": CUSTOMER} if get_item_content is not None else None
    }
    table.query.return_value = {
        "Items": [{"instructions": query_content}] if query_content is not None else []
    }
    db = MagicMock()
    db.Table.return_value = table
    return db, table


class PinnedInstructionTests(unittest.TestCase):
    def setUp(self):
        instruction_loader._pinned_cache.clear()
        instruction_loader._latest_cache.clear()

    def test_pinned_version_is_cached_after_the_first_read(self):
        db, table = _ddb(get_item_content="You are concise.")
        with patch.object(instruction_loader, "_get_dynamodb", return_value=db):
            self.assertEqual(get_instruction_text("inst-1", 3, CUSTOMER), "You are concise.")
            self.assertEqual(get_instruction_text("inst-1", 3, CUSTOMER), "You are concise.")
        table.get_item.assert_called_once()

    def test_a_missing_pinned_version_is_not_cached(self):
        db, table = _ddb(get_item_content=None)
        with patch.object(instruction_loader, "_get_dynamodb", return_value=db):
            self.assertIsNone(get_instruction_text("inst-1", 3, CUSTOMER))
            self.assertIsNone(get_instruction_text("inst-1", 3, CUSTOMER))
        self.assertEqual(table.get_item.call_count, 2)

    def test_pinned_cache_never_grows_past_its_bound(self):
        db, _ = _ddb(get_item_content="text")
        with patch.object(instruction_loader, "_get_dynamodb", return_value=db):
            for i in range(instruction_loader._PINNED_CACHE_MAX_SIZE + 50):
                get_instruction_text(f"inst-{i}", 1, CUSTOMER)
        self.assertEqual(
            len(instruction_loader._pinned_cache),
            instruction_loader._PINNED_CACHE_MAX_SIZE,
        )


class _Instructions:
    """The Instructions table: rows keyed (instructionId, version), immutable."""

    def __init__(self):
        self.rows: dict = {}
        self.calls: list = []
        self.fail_queries = False

    def add(self, instruction_id, version, text, creator=CUSTOMER):
        self.rows[(instruction_id, version)] = {"instructionId": instruction_id, "version": version,
                                                "name": "Persona", "instructions": text, "creator": creator}

    def get_item(self, Key, ConsistentRead=False):
        self.calls.append(("get_item", ConsistentRead))
        row = self.rows.get((Key["instructionId"], Key["version"]))
        return {"Item": copy.deepcopy(row)} if row else {}

    def query(self, KeyConditionExpression, ScanIndexForward, Limit, ConsistentRead=False,
              ProjectionExpression=None, ExpressionAttributeNames=None):
        self.calls.append(("query", ConsistentRead, ProjectionExpression and
                           [ExpressionAttributeNames[p] for p in ProjectionExpression.split(", ")]))
        if self.fail_queries:
            raise RuntimeError("ddb down")
        instruction_id = KeyConditionExpression.get_expression()["values"][1]
        rows = sorted((r for (i, _), r in self.rows.items() if i == instruction_id),
                      key=lambda r: r["version"], reverse=not ScanIndexForward)[:Limit]
        if ProjectionExpression:
            names = [ExpressionAttributeNames.get(p, p) for p in ProjectionExpression.split(", ")]
            rows = [{k: v for k, v in r.items() if k in names} for r in rows]
        return {"Items": copy.deepcopy(rows)}

    def count(self, call):
        return sum(1 for c in self.calls if c[0] == call)


class LatestInstructionTests(unittest.TestCase):
    def setUp(self):
        instruction_loader._pinned_cache.clear()
        instruction_loader._latest_cache.clear()
        self.table = _Instructions()
        db = MagicMock()
        db.Table.return_value = self.table
        patcher = patch.object(instruction_loader, "_get_dynamodb", return_value=db)
        patcher.start()
        self.addCleanup(patcher.stop)

    def test_a_commit_is_used_by_the_very_next_run(self):
        self.table.add("inst-1", 1, "Reply with the word APPLE.")
        self.assertEqual(get_instruction_text("inst-1", customer_id=CUSTOMER), "Reply with the word APPLE.")
        self.table.add("inst-1", 2, "Reply with the word BANANA.")
        self.assertEqual(get_instruction_text("inst-1", customer_id=CUSTOMER), "Reply with the word BANANA.")

    def test_an_unchanged_instruction_reads_its_text_once(self):
        self.table.add("inst-1", 1, "Reply with the word APPLE.")
        for _ in range(5):
            self.assertEqual(get_instruction_text("inst-1", customer_id=CUSTOMER), "Reply with the word APPLE.")
        # One version read per run; the text is read once.
        self.assertEqual((self.table.count("query"), self.table.count("get_item")), (5, 1))

    def test_the_version_read_is_consistent_and_leaves_the_text_out(self):
        self.table.add("inst-1", 1, "Reply with the word APPLE.")
        get_instruction_text("inst-1", customer_id=CUSTOMER)
        self.table.add("inst-1", 2, "Reply with the word BANANA.")
        get_instruction_text("inst-1", customer_id=CUSTOMER)
        self.assertEqual([c for c in self.table.calls if c[0] == "query"], [("query", True, ["version"])] * 2)
        self.assertTrue(all(c[1] is True for c in self.table.calls if c[0] == "get_item"))

    def test_a_pinned_reference_stays_on_its_version(self):
        self.table.add("inst-1", 1, "Reply with the word APPLE.")
        self.table.add("inst-1", 2, "Reply with the word BANANA.")
        self.assertEqual(get_instruction_text("inst-1", 1, customer_id=CUSTOMER), "Reply with the word APPLE.")
        self.assertEqual(get_instruction_text("inst-1", customer_id=CUSTOMER), "Reply with the word BANANA.")

    def test_a_missing_instruction_is_none_and_found_once_it_exists(self):
        self.assertIsNone(get_instruction_text("inst-gone", customer_id=CUSTOMER))
        self.table.add("inst-gone", 1, "Now here.")
        self.assertEqual(get_instruction_text("inst-gone", customer_id=CUSTOMER), "Now here.")

    def test_a_failed_version_read_serves_the_last_version_read(self):
        self.table.add("inst-1", 1, "Reply with the word APPLE.")
        get_instruction_text("inst-1", customer_id=CUSTOMER)
        self.table.fail_queries = True
        self.assertEqual(get_instruction_text("inst-1", customer_id=CUSTOMER), "Reply with the word APPLE.")
        self.assertIsNone(get_instruction_text("inst-never-read", customer_id=CUSTOMER))

    def test_invalidate_forgets_the_last_version_read(self):
        self.table.add("inst-1", 1, "v1")
        self.table.add("inst-2", 1, "v1")
        get_instruction_text("inst-1", customer_id=CUSTOMER)
        get_instruction_text("inst-2", customer_id=CUSTOMER)
        invalidate_instruction_cache("inst-1")
        self.assertEqual(len(instruction_loader._latest_cache), 1)
        invalidate_instruction_cache()
        self.assertEqual(len(instruction_loader._latest_cache), 0)

    def test_latest_cache_never_grows_past_its_bound(self):
        for i in range(instruction_loader._LATEST_CACHE_MAX_SIZE + 50):
            self.table.add(f"inst-{i}", 1, "text")
            get_instruction_text(f"inst-{i}", customer_id=CUSTOMER)
        self.assertEqual(
            len(instruction_loader._latest_cache),
            instruction_loader._LATEST_CACHE_MAX_SIZE,
        )

    def test_resolution_failure_returns_none(self):
        self.table.fail_queries = True
        self.assertIsNone(get_instruction_text("inst-1", customer_id=CUSTOMER))


class RunAfterCommitTest(unittest.TestCase):
    """A step that points at the instruction by id with no pinned version."""

    def setUp(self):
        instruction_loader._pinned_cache.clear()
        instruction_loader._latest_cache.clear()
        self.table = _Instructions()
        db = MagicMock()
        db.Table.return_value = self.table
        patcher = patch.object(instruction_loader, "_get_dynamodb", return_value=db)
        patcher.start()
        self.addCleanup(patcher.stop)

    def test_the_steps_prompt_follows_the_commit(self):
        import json
        from routes.retrieve import _build_node_configs

        nodes = [{"nodeId": "NODanswer", "nodeType": "RESPONSE_GENERATOR",
                  "config": json.dumps({"output_key": "generated_response", "instruction_id": "inst-1",
                                        "system_prompt": "inline fallback"})}]
        self.table.add("inst-1", 1, "Reply with the word APPLE.")
        self.assertEqual(_build_node_configs(nodes, CUSTOMER)[1]["NODanswer"]["system_prompt"], "Reply with the word APPLE.")
        self.table.add("inst-1", 2, "Reply with the word BANANA.")
        self.assertEqual(_build_node_configs(nodes, CUSTOMER)[1]["NODanswer"]["system_prompt"], "Reply with the word BANANA.")


class _Keyed:
    """A table of items keyed by two attributes, as get_item reads them."""

    def __init__(self, *key_names):
        self.key_names = key_names
        self.items: dict = {}
        self.reads = 0

    def put(self, *values):
        self.items[values] = dict(zip(self.key_names, values))

    def get_item(self, Key, ConsistentRead=False):
        self.reads += 1
        item = self.items.get(tuple(Key[k] for k in self.key_names))
        return {"Item": dict(item)} if item else {}


class VisibilityTests(unittest.TestCase):
    """F-13: an agent may name any instruction id, so the loader decides who may run it."""

    def setUp(self):
        instruction_loader._pinned_cache.clear()
        instruction_loader._latest_cache.clear()
        self.instructions = _Instructions()
        self.shares = _Keyed("sharedWithCustomerId", "instructionId")
        self.blocks = _Keyed("blockerCustomerId", "blockedCustomerId")
        tables = {"Instructions": self.instructions, "SharedInstructions": self.shares, "CustomerBlocks": self.blocks}
        db = MagicMock()
        db.Table.side_effect = lambda name: tables[name]
        patcher = patch.object(instruction_loader, "_get_dynamodb", return_value=db)
        patcher.start()
        self.addCleanup(patcher.stop)
        self.instructions.add("inst-victim", 1, "Patient intake persona: secret clinic notes.", creator="victim")
        self.instructions.add("inst-system", 1, "You are helpful.", creator="System")

    def test_another_customers_private_instruction_is_refused(self):
        self.assertIsNone(get_instruction_text("inst-victim", 1, "attacker"))
        self.assertIsNone(get_instruction_text("inst-victim", customer_id="attacker"))

    def test_the_cache_never_skips_the_check(self):
        self.assertIsNotNone(get_instruction_text("inst-victim", 1, "victim"))
        self.assertIsNone(get_instruction_text("inst-victim", 1, "attacker"))

    def test_the_owner_and_a_system_instruction_resolve(self):
        self.assertEqual(get_instruction_text("inst-victim", 1, "victim"), "Patient intake persona: secret clinic notes.")
        self.assertEqual(get_instruction_text("inst-system", 1, "anyone"), "You are helpful.")
        self.assertEqual(self.shares.reads, 0)

    def test_without_a_customer_only_a_system_instruction_resolves(self):
        self.assertIsNone(get_instruction_text("inst-victim", 1))
        self.assertEqual(get_instruction_text("inst-system", 1), "You are helpful.")

    def test_a_direct_share_resolves(self):
        self.shares.put("friend", "inst-victim")
        self.assertIsNotNone(get_instruction_text("inst-victim", 1, "friend"))
        self.assertIsNone(get_instruction_text("inst-victim", 1, "attacker"))

    def test_a_public_share_resolves_unless_either_blocked_the_other(self):
        self.shares.put("PUBLIC", "inst-victim")
        self.assertIsNotNone(get_instruction_text("inst-victim", 1, "reader"))
        self.blocks.put("victim", "reader")
        self.assertIsNone(get_instruction_text("inst-victim", 1, "reader"))
        self.blocks.items.clear()
        self.blocks.put("reader", "victim")
        self.assertIsNone(get_instruction_text("inst-victim", 1, "reader"))

    def test_a_revoked_share_stops_resolving_at_once(self):
        self.shares.put("friend", "inst-victim")
        self.assertIsNotNone(get_instruction_text("inst-victim", 1, "friend"))
        self.shares.items.clear()
        self.assertIsNone(get_instruction_text("inst-victim", 1, "friend"))

    def test_a_system_agents_step_keeps_a_public_shared_instruction(self):
        # System agents in dev and prod name customer-created, PUBLIC-shared instructions.
        self.shares.put("PUBLIC", "inst-victim")
        self.blocks.put("victim", "reader")
        self.assertIsNotNone(get_instruction_text("inst-victim", 1, "reader", agent_owner="System"))
        self.assertIsNotNone(get_instruction_text("inst-victim", 1, None, agent_owner="System"))
        self.assertIsNone(get_instruction_text("inst-victim", 1, "reader", agent_owner="reader"))
        self.assertIsNone(get_instruction_text("inst-victim", 1, None))

    def test_a_system_agent_gets_no_private_instruction(self):
        self.assertIsNone(get_instruction_text("inst-victim", 1, "attacker", agent_owner="System"))
        self.assertIsNone(get_instruction_text("inst-victim", 1, None, agent_owner="System"))

    def test_the_graph_paths_pass_the_agents_owner(self):
        import json
        from routes.retrieve import _build_node_configs

        self.shares.put("PUBLIC", "inst-victim")
        nodes = [{"nodeId": "NODanswer", "nodeType": "RESPONSE_GENERATOR",
                  "config": json.dumps({"instruction_id": "inst-victim", "instruction_version": 1,
                                        "system_prompt": "inline fallback"})}]
        self.assertEqual(_build_node_configs(nodes, None, "System")[1]["NODanswer"]["system_prompt"],
                         "Patient intake persona: secret clinic notes.")
        self.assertEqual(_build_node_configs(nodes, None, "someone")[1]["NODanswer"]["system_prompt"],
                         "inline fallback")

    def test_a_row_without_a_creator_is_refused(self):
        self.instructions.add("inst-orphan", 1, "text", creator=None)
        self.assertIsNone(get_instruction_text("inst-orphan", 1, "anyone"))

    def test_an_agent_naming_someone_elses_instruction_runs_on_its_inline_prompt(self):
        import json
        from routes.retrieve import _build_node_configs, _prepare_agent_node_configs

        nodes = [{"nodeId": "NODanswer", "nodeType": "RESPONSE_GENERATOR",
                  "config": json.dumps({"output_key": "generated_response", "instruction_id": "inst-victim",
                                        "instruction_version": 1, "system_prompt": "inline fallback"})}]
        self.assertEqual(_build_node_configs(nodes, "attacker")[1]["NODanswer"]["system_prompt"], "inline fallback")
        self.assertEqual(_prepare_agent_node_configs(nodes, {}, "attacker")[1], "inline fallback")
        self.assertEqual(_build_node_configs(nodes, "victim")[1]["NODanswer"]["system_prompt"],
                         "Patient intake persona: secret clinic notes.")

    def test_a_helper_and_a_subagent_persona_are_scoped_too(self):
        from graph import helper_loader
        from graph.subagent import _profile_persona

        profile = {"name": "researcher", "instruction_id": "inst-victim", "instruction_version": 1}
        self.assertIsNone(_profile_persona(profile, "attacker"))
        self.assertNotIn("system_prompt", helper_loader._runs_as(profile, {}, "attacker"))
        self.assertIsNotNone(_profile_persona(profile, "victim"))


class HelperInstructionScopeTests(unittest.TestCase):
    """A helper in the customer's own library may name any instruction id; a step
    that runs as it gets that instruction's text only on the same terms."""

    def setUp(self):
        VisibilityTests.setUp(self)

    def _attach(self, customer_id: str, instruction_id: str) -> dict:
        from graph import helper_loader

        row = {"customerId": customer_id, "helperId": "HLP1", "name": "researcher",
               "instructionId": instruction_id, "instructionVersion": 1}
        node_type_map = {"NODanswer": "RESPONSE_GENERATOR"}
        node_configs = {"NODanswer": {"helper": "HLP1", "output_key": "generated_response"}}
        with patch.object(helper_loader, "_rows", return_value={"HLP1": row}):
            helper_loader.attach_helpers(customer_id, node_type_map, node_configs)
        return node_configs["NODanswer"]

    def test_a_helper_naming_another_customers_instruction_runs_without_its_text(self):
        config = self._attach("attacker", "inst-victim")
        self.assertNotIn("system_prompt", config)
        self.assertEqual(config.get("helper_name"), "researcher")

    def test_a_helper_on_its_owners_or_a_system_instruction_gets_the_text(self):
        self.assertEqual(self._attach("victim", "inst-victim")["system_prompt"],
                         "Patient intake persona: secret clinic notes.")
        self.assertEqual(self._attach("anyone", "inst-system")["system_prompt"], "You are helpful.")

    def test_a_helper_on_an_instruction_shared_with_the_customer_gets_the_text(self):
        self.shares.put("friend", "inst-victim")
        self.assertIn("system_prompt", self._attach("friend", "inst-victim"))


class EmptyReferenceTests(unittest.TestCase):
    def test_empty_id_resolves_to_none_without_touching_ddb(self):
        db = MagicMock()
        with patch.object(instruction_loader, "_get_dynamodb", db):
            self.assertIsNone(get_instruction_text(""))
        db.assert_not_called()


if __name__ == "__main__":
    unittest.main()
