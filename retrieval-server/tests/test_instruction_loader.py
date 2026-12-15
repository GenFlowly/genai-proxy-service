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
"""
import copy
import unittest
from unittest.mock import MagicMock, patch

from graph import instruction_loader
from graph.instruction_loader import get_instruction_text, invalidate_instruction_cache


def _ddb(get_item_content=None, query_content=None):
    table = MagicMock()
    table.get_item.return_value = {
        "Item": {"instructions": get_item_content} if get_item_content is not None else None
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
            self.assertEqual(get_instruction_text("inst-1", 3), "You are concise.")
            self.assertEqual(get_instruction_text("inst-1", 3), "You are concise.")
        table.get_item.assert_called_once()

    def test_a_missing_pinned_version_is_not_cached(self):
        db, table = _ddb(get_item_content=None)
        with patch.object(instruction_loader, "_get_dynamodb", return_value=db):
            self.assertIsNone(get_instruction_text("inst-1", 3))
            self.assertIsNone(get_instruction_text("inst-1", 3))
        self.assertEqual(table.get_item.call_count, 2)

    def test_pinned_cache_never_grows_past_its_bound(self):
        db, _ = _ddb(get_item_content="text")
        with patch.object(instruction_loader, "_get_dynamodb", return_value=db):
            for i in range(instruction_loader._PINNED_CACHE_MAX_SIZE + 50):
                get_instruction_text(f"inst-{i}", 1)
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

    def add(self, instruction_id, version, text):
        self.rows[(instruction_id, version)] = {"instructionId": instruction_id, "version": version,
                                                "name": "Persona", "instructions": text}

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
        self.assertEqual(get_instruction_text("inst-1"), "Reply with the word APPLE.")
        self.table.add("inst-1", 2, "Reply with the word BANANA.")
        self.assertEqual(get_instruction_text("inst-1"), "Reply with the word BANANA.")

    def test_an_unchanged_instruction_reads_its_text_once(self):
        self.table.add("inst-1", 1, "Reply with the word APPLE.")
        for _ in range(5):
            self.assertEqual(get_instruction_text("inst-1"), "Reply with the word APPLE.")
        # One version read per run; the text is read once.
        self.assertEqual((self.table.count("query"), self.table.count("get_item")), (5, 1))

    def test_the_version_read_is_consistent_and_leaves_the_text_out(self):
        self.table.add("inst-1", 1, "Reply with the word APPLE.")
        get_instruction_text("inst-1")
        self.table.add("inst-1", 2, "Reply with the word BANANA.")
        get_instruction_text("inst-1")
        self.assertEqual([c for c in self.table.calls if c[0] == "query"], [("query", True, ["version"])] * 2)
        self.assertTrue(all(c[1] is True for c in self.table.calls if c[0] == "get_item"))

    def test_a_pinned_reference_stays_on_its_version(self):
        self.table.add("inst-1", 1, "Reply with the word APPLE.")
        self.table.add("inst-1", 2, "Reply with the word BANANA.")
        self.assertEqual(get_instruction_text("inst-1", 1), "Reply with the word APPLE.")
        self.assertEqual(get_instruction_text("inst-1"), "Reply with the word BANANA.")

    def test_a_missing_instruction_is_none_and_found_once_it_exists(self):
        self.assertIsNone(get_instruction_text("inst-gone"))
        self.table.add("inst-gone", 1, "Now here.")
        self.assertEqual(get_instruction_text("inst-gone"), "Now here.")

    def test_a_failed_version_read_serves_the_last_version_read(self):
        self.table.add("inst-1", 1, "Reply with the word APPLE.")
        get_instruction_text("inst-1")
        self.table.fail_queries = True
        self.assertEqual(get_instruction_text("inst-1"), "Reply with the word APPLE.")
        self.assertIsNone(get_instruction_text("inst-never-read"))

    def test_invalidate_forgets_the_last_version_read(self):
        self.table.add("inst-1", 1, "v1")
        self.table.add("inst-2", 1, "v1")
        get_instruction_text("inst-1")
        get_instruction_text("inst-2")
        invalidate_instruction_cache("inst-1")
        self.assertEqual(len(instruction_loader._latest_cache), 1)
        invalidate_instruction_cache()
        self.assertEqual(len(instruction_loader._latest_cache), 0)

    def test_latest_cache_never_grows_past_its_bound(self):
        for i in range(instruction_loader._LATEST_CACHE_MAX_SIZE + 50):
            self.table.add(f"inst-{i}", 1, "text")
            get_instruction_text(f"inst-{i}")
        self.assertEqual(
            len(instruction_loader._latest_cache),
            instruction_loader._LATEST_CACHE_MAX_SIZE,
        )

    def test_resolution_failure_returns_none(self):
        self.table.fail_queries = True
        self.assertIsNone(get_instruction_text("inst-1"))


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
        self.assertEqual(_build_node_configs(nodes)[1]["NODanswer"]["system_prompt"], "Reply with the word APPLE.")
        self.table.add("inst-1", 2, "Reply with the word BANANA.")
        self.assertEqual(_build_node_configs(nodes)[1]["NODanswer"]["system_prompt"], "Reply with the word BANANA.")


class EmptyReferenceTests(unittest.TestCase):
    def test_empty_id_resolves_to_none_without_touching_ddb(self):
        db = MagicMock()
        with patch.object(instruction_loader, "_get_dynamodb", db):
            self.assertIsNone(get_instruction_text(""))
        db.assert_not_called()


if __name__ == "__main__":
    unittest.main()
