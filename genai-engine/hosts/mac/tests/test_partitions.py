"""A partition attached or removed through the sidecar (I-9 rule 20; review
findings 4-6): nothing of a removed account remains, and neither operation
runs while a run is pending."""
import json
import os
import sqlite3
import time

from hosts.mac.tests.harness import IDENTITY
from hosts.mac.tests.test_durability import PARK_GRAPH, SPAWN_GRAPH, _Durable, _graphs, _seed

CUST = json.dumps({"mode": "signedIn", "partition": "cust-1", "user": {"id": "u1"}})
_ID_COLUMNS = ("workflow_uuid", "workflow_id", "thread_id", "run_id", "destination_uuid", "parent_workflow_id",
               "child_workflow_id")


class PartitionTest(_Durable):
    def _ids_of(self, runs: list[str]) -> set[str]:
        conn = self.sidecar.db()
        try:
            found = set(runs)
            frontier = list(runs)
            while frontier:
                marks = ",".join("?" * len(frontier))
                children = [r[0] for r in conn.execute(
                    f"SELECT workflow_uuid FROM workflow_status WHERE parent_workflow_id IN ({marks})", frontier)]
                frontier = [c for c in children if c not in found]
                found.update(frontier)
            return found
        finally:
            conn.close()

    def _leftovers(self, account: str, ids: set[str]) -> dict:
        conn = self.sidecar.db()
        try:
            out = {}
            for (table,) in conn.execute("SELECT name FROM sqlite_master WHERE type = 'table'"):
                columns = [r[1] for r in conn.execute(f"PRAGMA table_info({table})")]
                n = 0
                if "account_id" in columns:
                    n += conn.execute(f"SELECT COUNT(*) FROM {table} WHERE account_id = ?", (account,)).fetchone()[0]
                for column in [c for c in columns if c in _ID_COLUMNS]:
                    marks = ",".join("?" * len(ids))
                    n += conn.execute(f"SELECT COUNT(*) FROM {table} WHERE {column} IN ({marks})",
                                      list(ids)).fetchone()[0]
                if n:
                    out[table] = n
            return out
        finally:
            conn.close()

    def test_nothing_of_a_removed_account_remains_and_a_pending_run_blocks_it(self):
        _seed(self.sidecar, "cust-1")
        self.script.tool_calls["SPAWN"] = [{"id": "call_1", "type": "function", "function": {
            "name": "spawn_agent", "arguments": json.dumps({"purpose": "p", "prompt": "CHILD task"})}}]
        self.script.answers["SPAWN"] = "parent"
        spawned = self.turn("SPAWN a child", graph=SPAWN_GRAPH, identity=CUST)
        self.done(spawned)
        parked = self.turn("park for cust-1", graph=PARK_GRAPH, identity=CUST)
        self.parked(parked)
        folder = os.path.join(self.sidecar.data_dir, "blobs", "cust-1", "C1")
        os.makedirs(folder)
        with open(os.path.join(folder, "a.png"), "wb") as f:
            f.write(b"png")
        local = self.turn("a local turn", graph=PARK_GRAPH)
        self.parked(local)

        with self.sidecar.client() as c:
            busy = c.delete("/engine/partitions/cust-1")
            self.assertEqual((busy.status_code, busy.json()), (409, {"code": "PARTITION_BUSY"}))
            busy = c.post("/engine/partitions/attach", json={"from": "local", "to": "cust-2"})
            self.assertEqual(busy.status_code, 409)
        self.resume(parked, identity=CUST)
        self.done(parked)
        self.resume(local)
        self.done(local)
        time.sleep(0.5)

        ids = self._ids_of([spawned, parked])
        self.assertGreater(len(ids), 2)
        with self.sidecar.client() as c:
            removed = c.delete("/engine/partitions/cust-1")
        self.assertEqual(removed.status_code, 200, removed.text)
        self.assertEqual(removed.json()["blobs"], 1)
        self.assertEqual(self._leftovers("cust-1", ids), {})
        self.assertFalse(os.path.exists(os.path.join(self.sidecar.data_dir, "blobs", "cust-1")))
        self.assertTrue(self._leftovers("local", {local}))

        with self.sidecar.client() as c:
            attached = c.post("/engine/partitions/attach", json={"from": "local", "to": "cust-2"})
        self.assertEqual(attached.status_code, 200, attached.text)
        self.assertEqual(self._leftovers("local", {"-"}), {})
        conn = self.sidecar.db()
        try:
            owner = conn.execute("SELECT account_id FROM runs WHERE run_id = ?", (local,)).fetchone()[0]
        finally:
            conn.close()
        self.assertEqual(owner, "cust-2")

    def test_counts_say_what_a_partition_holds_here(self):
        _seed(self.sidecar, "cust-1")
        with self.sidecar.client() as c:
            counted = c.get("/engine/partitions/cust-1/counts")
            self.assertEqual(counted.status_code, 200, counted.text)
            self.assertEqual(counted.json(), {"conversations": 0, "projects": 0, "agents": len(_graphs()), "instructions": 0,
                                              "parts": 0, "connectors": 0, "jobs": 0, "onlyHere": 0})
            self.assertEqual(c.get("/engine/partitions/cust-2/counts").json()["agents"], 0)
            self.assertEqual(c.get("/engine/partitions/bad%20id/counts").status_code, 400)

    def test_the_counts_of_an_account_say_how_much_is_only_on_this_mac(self):
        with self.sidecar.client() as c:
            for identity in (CUST, IDENTITY):
                made = c.post("/api/v1/project", json={"name": "Garden", "space": "build"}, headers={"X-Identity": identity})
                self.assertLess(made.status_code, 300, made.text)
            counts = {account: c.get(f"/engine/partitions/{account}/counts").json() for account in ("cust-1", "cust-2", "local")}
        self.assertEqual([(n["projects"], n["onlyHere"]) for n in (counts["cust-1"], counts["cust-2"])], [(1, 1), (0, 0)])
        # This Mac's own rows never sync, so there is nothing to compare them with.
        self.assertEqual((counts["local"]["projects"], "onlyHere" in counts["local"]), (1, False))
