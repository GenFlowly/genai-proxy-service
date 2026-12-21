"""
The agent a run loads (UA-207). A Commit rewrites the agent's live graph row
(version 0) and its changed step rows in one transaction. Every run reads the
graph row with a strongly consistent read, so the run right after a Commit
uses the new version; the steps are cached with the row they came with, so an
unchanged agent costs one small read per run.

Run with `python -m unittest tests.test_graph_loader`.

DynamoDB is faked with the three calls graph_loader makes: get_item and query
on CustomerGraphs, batch_get_item on CustomerGraphNodes.
"""
import copy
import json
import unittest
from unittest.mock import patch

import graph.graph_loader as loader
from graph import dynamic_graph
from routes import retrieve

AGENT = "GRPagent"
STEP = "NODanswer"
OWNER = "CUSTowner"


class _Table:
    def __init__(self, db):
        self.db = db

    def get_item(self, Key, ConsistentRead=False):
        self.db.calls.append(("get_item", Key["graphId"], ConsistentRead))
        if self.db.fail:
            raise RuntimeError("DynamoDB is down")
        row = self.db.graphs.get(Key["graphId"])
        return {"Item": copy.deepcopy(row)} if row else {}

    def query(self, IndexName, KeyConditionExpression, FilterExpression, Limit):
        owner = KeyConditionExpression.get_expression()["values"][1]
        self.db.calls.append(("query", owner))
        rows = [r for r in self.db.graphs.values()
                if r.get("customerId") == owner and r.get("isDefault") is True and "deletedAt" not in r]
        return {"Items": copy.deepcopy(rows)}


class _DynamoDB:
    def __init__(self):
        self.graphs: dict = {}
        self.nodes: dict = {}
        self.calls: list = []
        self.fail = False

    def Table(self, name):
        assert name == "CustomerGraphs", name
        return _Table(self)

    def batch_get_item(self, RequestItems):
        request = RequestItems["CustomerGraphNodes"]
        ids = [k["nodeId"] for k in request["Keys"]]
        self.calls.append(("batch_get_item", tuple(ids), request.get("ConsistentRead", False)))
        if self.fail:
            raise RuntimeError("DynamoDB is down")
        return {"Responses": {"CustomerGraphNodes": [copy.deepcopy(self.nodes[i]) for i in ids if i in self.nodes]}}

    def add_agent(self, graph_id, owner, prompt, is_default=False, step=STEP):
        self.nodes[step] = {"nodeId": step, "version": 0, "nodeType": "RESPONSE_GENERATOR", "name": "Answer",
                            "customerId": owner, "latestVersion": 1,
                            "config": json.dumps({"output_key": "generated_response", "system_prompt": prompt})}
        self.graphs[graph_id] = {
            "graphId": graph_id, "version": 0, "customerId": owner, "name": graph_id, "isDefault": is_default,
            "nodeIds": [step], "entryPoint": step, "maxIterations": 10, "latestVersion": 1,
            "updatedAt": "2026-12-15T10:00:00Z",
            "edges": json.dumps({"edges": [{"from": step, "to": "__end__"}]}),
        }

    def commit(self, graph_id, prompt, step=STEP):
        """What a Commit writes: the changed step row and the graph row, at the next version."""
        graph = self.graphs[graph_id]
        version = graph["latestVersion"] + 1
        config = json.loads(self.nodes[step]["config"])
        self.nodes[step] = {**self.nodes[step], "latestVersion": version,
                            "config": json.dumps({**config, "system_prompt": prompt})}
        self.graphs[graph_id] = {**graph, "latestVersion": version, "updatedAt": f"2026-12-15T10:00:0{version}Z"}

    def add_coding_step(self, graph_id, step):
        """A Commit that adds a Coding agent step, which makes the agent a Code agent."""
        graph = self.graphs[graph_id]
        version = graph["latestVersion"] + 1
        self.nodes[step] = {"nodeId": step, "version": 0, "nodeType": "CODING_AGENT", "name": "Code",
                            "customerId": graph["customerId"], "latestVersion": version, "config": json.dumps({})}
        self.graphs[graph_id] = {**graph, "nodeIds": [*graph["nodeIds"], step], "latestVersion": version,
                                 "updatedAt": f"2026-12-15T10:00:0{version}Z"}

    def count(self, call):
        return sum(1 for c in self.calls if c[0] == call)


def _prompt(graph_data) -> str:
    _, nodes = graph_data
    return json.loads(nodes[0]["config"])["system_prompt"]


class _LoaderTest(unittest.TestCase):
    def setUp(self):
        self.db = _DynamoDB()
        self.metrics: list = []
        patches = [
            patch.object(loader, "_get_dynamodb", return_value=self.db),
            patch.object(loader, "_graph_cache", loader.BoundedCache(loader._CACHE_MAX_SIZE)),
            patch.object(loader, "count", side_effect=lambda name, *a, **k: self.metrics.append(name)),
        ]
        for p in patches:
            p.start()
            self.addCleanup(p.stop)


class AgentByIdTest(_LoaderTest):
    def test_a_committed_change_is_used_by_the_very_next_run(self):
        self.db.add_agent(AGENT, OWNER, "Reply with the word APPLE.")
        self.assertEqual(_prompt(loader.get_graph_and_nodes_by_id(AGENT)), "Reply with the word APPLE.")

        self.db.commit(AGENT, "Reply with the word BANANA.")

        graph_data = loader.get_graph_and_nodes_by_id(AGENT)
        self.assertEqual(_prompt(graph_data), "Reply with the word BANANA.")
        self.assertEqual(graph_data[0]["latestVersion"], 2)

    def test_an_unchanged_agent_reuses_its_steps(self):
        self.db.add_agent(AGENT, OWNER, "Reply with the word APPLE.")
        for _ in range(5):
            self.assertEqual(_prompt(loader.get_graph_and_nodes_by_id(AGENT)), "Reply with the word APPLE.")
        # One small read of the graph row per run; the steps are read once.
        self.assertEqual(self.db.count("get_item"), 5)
        self.assertEqual(self.db.count("batch_get_item"), 1)

    def test_every_read_is_strongly_consistent(self):
        self.db.add_agent(AGENT, OWNER, "Reply with the word APPLE.")
        loader.get_graph_and_nodes_by_id(AGENT)
        self.db.commit(AGENT, "Reply with the word BANANA.")
        loader.get_graph_and_nodes_by_id(AGENT)
        self.assertTrue(all(call[-1] is True for call in self.db.calls), self.db.calls)

    def test_a_deleted_agent_is_gone_at_once(self):
        self.db.add_agent(AGENT, OWNER, "Reply with the word APPLE.")
        loader.get_graph_and_nodes_by_id(AGENT)
        self.db.graphs[AGENT]["deletedAt"] = "2026-12-15T10:01:00Z"
        self.assertIsNone(loader.get_graph_and_nodes_by_id(AGENT))
        self.assertIsNone(loader.get_graph_and_nodes_by_id("GRPmissing"))

    def test_steps_changed_alone_are_reloaded_after_the_ttl(self):
        self.db.add_agent(AGENT, OWNER, "Reply with the word APPLE.")
        loader.get_graph_and_nodes_by_id(AGENT)
        # A write to a step row alone (an admin migration) leaves the graph row as it was.
        self.db.nodes[STEP]["config"] = json.dumps({"system_prompt": "Reply with the word CHERRY."})
        self.assertEqual(_prompt(loader.get_graph_and_nodes_by_id(AGENT)), "Reply with the word APPLE.")
        later = loader.time.monotonic() + loader._CACHE_TTL_SECONDS + 1
        with patch.object(loader.time, "monotonic", return_value=later):
            self.assertEqual(_prompt(loader.get_graph_and_nodes_by_id(AGENT)), "Reply with the word CHERRY.")

    def test_a_failed_read_serves_the_cached_agent_and_counts_it(self):
        self.db.add_agent(AGENT, OWNER, "Reply with the word APPLE.")
        loader.get_graph_and_nodes_by_id(AGENT)
        self.db.fail = True
        self.assertEqual(_prompt(loader.get_graph_and_nodes_by_id(AGENT)), "Reply with the word APPLE.")
        self.assertIsNone(loader.get_graph_and_nodes_by_id("GRPnever_loaded"))
        self.assertEqual(self.metrics, ["graph_stale_serve_total", "graph_stale_serve_total"])


class DefaultAgentTest(_LoaderTest):
    def test_a_commit_to_the_default_agent_is_used_by_the_next_run(self):
        self.db.add_agent(AGENT, OWNER, "Reply with the word APPLE.", is_default=True)
        self.assertEqual(_prompt(loader.get_default_graph_and_nodes(OWNER)), "Reply with the word APPLE.")
        self.db.commit(AGENT, "Reply with the word BANANA.")
        self.assertEqual(_prompt(loader.get_default_graph_and_nodes(OWNER)), "Reply with the word BANANA.")
        # Which graph is the default was looked up once.
        self.assertEqual(self.db.count("query"), 1)

    def test_an_unchanged_default_agent_costs_one_read_per_run(self):
        self.db.add_agent(AGENT, OWNER, "Reply with the word APPLE.", is_default=True)
        for _ in range(3):
            loader.get_default_graph_and_nodes(OWNER)
        self.assertEqual((self.db.count("query"), self.db.count("get_item"), self.db.count("batch_get_item")),
                         (1, 3, 1))

    def test_a_new_default_is_found_when_the_old_one_stops_being_one(self):
        self.db.add_agent(AGENT, OWNER, "Reply with the word APPLE.", is_default=True)
        loader.get_default_graph_and_nodes(OWNER)
        self.db.graphs[AGENT]["isDefault"] = False
        self.db.add_agent("GRPother", OWNER, "Reply with the word PLUM.", is_default=True, step="NODother")
        graph_data = loader.get_default_graph_and_nodes(OWNER)
        self.assertEqual(graph_data[0]["graphId"], "GRPother")
        self.assertEqual(_prompt(graph_data), "Reply with the word PLUM.")

    def test_without_an_own_default_the_system_default_runs(self):
        self.db.add_agent("GRPsystem", loader.SYSTEM_GRAPH_OWNER, "Reply with the word KIWI.",
                          is_default=True, step="NODsystem")
        self.assertEqual(_prompt(loader.get_default_graph_and_nodes(OWNER)), "Reply with the word KIWI.")
        self.db.commit("GRPsystem", "Reply with the word LIME.", step="NODsystem")
        self.assertEqual(_prompt(loader.get_default_graph_and_nodes(OWNER)), "Reply with the word LIME.")
        self.db.graphs.pop("GRPsystem")
        self.assertIsNone(loader.get_default_graph_and_nodes(OWNER))

    def test_an_own_default_with_a_coding_step_gives_way_to_the_system_default(self):
        # UA-336: a Code agent belongs to Build, so a chat with no agent picked never runs it.
        self.db.add_agent("GRPsystem", loader.SYSTEM_GRAPH_OWNER, "Reply with the word KIWI.",
                          is_default=True, step="NODsystem")
        self.db.add_agent(AGENT, OWNER, "Reply with the word APPLE.", is_default=True)
        self.assertEqual(_prompt(loader.get_default_graph_and_nodes(OWNER)), "Reply with the word APPLE.")

        self.db.add_coding_step(AGENT, "NODcode")
        graph_data = loader.get_default_graph_and_nodes(OWNER)
        self.assertEqual(graph_data[0]["graphId"], "GRPsystem")
        self.assertEqual(_prompt(graph_data), "Reply with the word KIWI.")
        # The coding step is seen on the steps already loaded: no read of its own.
        self.assertEqual(self.db.count("query"), 2)
        self.assertEqual(self.db.count("batch_get_item"), 3)

        # Picked by id (the Build page), the Code agent still runs.
        self.assertEqual(loader.get_graph_and_nodes_by_id(AGENT)[0]["graphId"], AGENT)

        self.db.graphs.pop("GRPsystem")
        self.assertIsNone(loader.get_default_graph_and_nodes(OWNER))


class RunAfterCommitTest(_LoaderTest):
    """What a run builds from the agent: the steps' configs and the compiled graph."""

    def setUp(self):
        super().setUp()
        for name in ("_graph_cache", "_durable_graph_cache"):
            p = patch.object(dynamic_graph, name, loader.BoundedCache(8))
            p.start()
            self.addCleanup(p.stop)

    def test_the_run_right_after_a_commit_gets_the_new_instruction(self):
        self.db.add_agent(AGENT, OWNER, "Reply with the word APPLE.")
        first = retrieve._resolve_graph(OWNER, AGENT)
        self.db.commit(AGENT, "Reply with the word BANANA.")
        second = retrieve._resolve_graph(OWNER, AGENT)

        node_configs = second[3]
        self.assertEqual(node_configs[STEP]["system_prompt"], "Reply with the word BANANA.")
        self.assertIsNot(first[0], second[0])  # the compiled graph follows the new version
        third = retrieve._resolve_graph(OWNER, AGENT)
        self.assertIs(second[0], third[0])  # and is reused while nothing changes


if __name__ == "__main__":
    unittest.main()
