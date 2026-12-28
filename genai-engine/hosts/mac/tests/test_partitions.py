"""A partition attached or removed through the sidecar (I-9 rule 20; review
findings 4-6): nothing of a removed account remains, and neither operation
runs while a run is pending."""
import json
import os
import sqlite3
import time
import unittest
from unittest.mock import patch

from fastapi.testclient import TestClient

from hosts.mac.tests.test_durability import PARK_GRAPH, SPAWN_GRAPH, _Durable, _graphs, _seed

CUST = json.dumps({"mode": "signedIn", "partition": "cust-1", "user": {"id": "u1"}})
_ID_COLUMNS = ("workflow_uuid", "workflow_id", "thread_id", "run_id", "destination_uuid", "parent_workflow_id",
               "child_workflow_id")


class StartingTest(unittest.TestCase):
    def test_no_partition_is_read_or_written_before_the_engine_is_ready(self):
        from hosts.mac import api, use_mac_bindings

        use_mac_bindings()
        import durable_runtime

        client = TestClient(api.create_app(b"token", version="1").app)
        with patch.object(durable_runtime, "is_ready", return_value=False):
            for method, path, body in (("GET", "keys-in-cloud", None), ("GET", "vendor-keys", None),
                                       ("POST", "key-set", {"namespace": "llm", "vendor": "openai"})):
                said = client.request(method, f"/engine/partitions/cust-1/{path}", json=body)
                self.assertEqual((said.status_code, said.json()["code"]), (503, "ENGINE_STARTING"), path)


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
            self.assertEqual(counted.json(), {"conversations": 0, "agents": len(_graphs()), "instructions": 0,
                                              "parts": 0, "connectors": 0, "jobs": 0})
            self.assertEqual(c.get("/engine/partitions/cust-2/counts").json()["agents"], 0)
            self.assertEqual(c.get("/engine/partitions/bad%20id/counts").status_code, 400)

    def _write(self, statement: str, *rows: tuple) -> None:
        conn = sqlite3.connect(f"{self.sidecar.data_dir}/engine.sqlite", timeout=30)
        try:
            conn.executemany(statement, rows)
            conn.commit()
        finally:
            conn.close()

    def _vendor_key(self, partition: str, name: str, **fields) -> None:
        namespace, vendor = name.split("/")
        row = {"keyName": name, "namespace": namespace, "vendor": vendor, "setOn": "website", "updatedAt": "2026-12-20T00:00:00Z",
               "customerId": partition, **fields}
        self._write("INSERT INTO items (account_id, tbl, pk, body) VALUES (?, 'VendorKeys', ?, ?)", (partition, name, json.dumps(row)))

    def _asked(self, partition: str) -> None:
        self._write("INSERT INTO engine_meta (key, value) VALUES (?, ?)", (f"cloud_keys_since:{partition}", "2026-12-24T12:00:00Z"))

    def _vendor_rows(self, partition: str) -> dict:
        conn = self.sidecar.db()
        try:
            return {pk: json.loads(body) for pk, body in
                    conn.execute("SELECT pk, body FROM items WHERE account_id = ? AND tbl = 'VendorKeys'", (partition,))}
        finally:
            conn.close()

    def test_says_which_of_a_partitions_keys_the_cloud_has_once_it_was_asked_and_which_it_has_a_row_of(self):
        with self.sidecar.client() as c:
            unknown = c.get("/engine/partitions/cust-1/keys-in-cloud")
            self.assertEqual((unknown.status_code, unknown.json()["code"]), (503, "ENGINE_STARTING"), "not the same as none")
            self._asked("cust-1")
            named = c.get("/engine/partitions/cust-1/keys-in-cloud")
            self.assertEqual((named.status_code, named.json()), (200, {"keys": []}))
            self._vendor_key("cust-1", "llm/openai")
            self.assertEqual(c.get("/engine/partitions/cust-1/vendor-keys").json(), {"keys": [{"namespace": "llm", "vendor": "openai"}]})
            self.assertEqual(c.get("/engine/partitions/cust-2/vendor-keys").json(), {"keys": []})
            for route in ("keys-in-cloud", "vendor-keys"):
                self.assertEqual(c.get(f"/engine/partitions/bad%20id/{route}").status_code, 400)

    def test_an_attach_leaves_the_accounts_key_and_address_together_until_the_app_replaced_both(self):
        theirs = {"endpoint": "https://account.example", "webVendor": "Zilliz", "cloudUpdatedAt": "2026-12-20T00:00:00Z"}
        its = {"endpoint": "https://this-mac.example", "webVendor": "Zilliz", "updatedAt": "2026-12-22T00:00:00Z", "setOn": "Here"}
        self._vendor_key("cust-1", "vectordb/zilliz", **theirs)
        self._vendor_key("cust-1", "llm/openai", selectedModel="theirs", cloudUpdatedAt="2026-12-20T00:00:00Z")
        self._vendor_key("local", "vectordb/zilliz", **its)
        self._vendor_key("local", "llm/openai", selectedModel="its")
        with self.sidecar.client() as c:
            before = self._vendor_rows("cust-1"), self._vendor_rows("local")
            for staying in ("zilliz", [{"namespace": "tool", "vendor": "zilliz"}], [{"namespace": "vectordb", "vendor": "x' OR '1"}], ["zilliz"]):
                refused = c.post("/engine/partitions/attach", json={"from": "local", "to": "cust-1", "staying": staying})
                self.assertEqual(refused.status_code, 400, staying)
            self.assertEqual((self._vendor_rows("cust-1"), self._vendor_rows("local")), before)

            attached = c.post("/engine/partitions/attach", json={"from": "local", "to": "cust-1", "staying": [{"namespace": "vectordb", "vendor": "zilliz"}]})
            self.assertEqual(attached.status_code, 200, attached.text)
            rows = self._vendor_rows("cust-1")
            self.assertEqual(rows["vectordb/zilliz"], before[0]["vectordb/zilliz"])
            self.assertEqual((rows["llm/openai"]["selectedModel"], rows["llm/openai"]["customerId"]), ("its", "cust-1"), "one that goes along")
            self.assertEqual(self._vendor_rows("local"), {"vectordb/zilliz": before[1]["vectordb/zilliz"]})

            self.assertEqual(c.post("/engine/partitions/cust-1/key-set", json={"namespace": "vectordb", "vendor": "zilliz"}).status_code, 200)
        row = self._vendor_rows("cust-1")["vectordb/zilliz"]
        self.assertEqual((row["endpoint"], row["cloudUpdatedAt"], row["customerId"]), ("https://this-mac.example", "2026-12-20T00:00:00Z", "cust-1"))
        self.assertGreater(row["updatedAt"], its["updatedAt"], "set now, not when This Mac's was")
        self.assertNotIn(row["setOn"], ("website", "Here"))
        self.assertEqual(self._vendor_rows("local"), {}, "the next account that syncs gets nothing of it")

    def test_a_key_the_app_sets_itself_is_written_in_the_partitions_own_row(self):
        def rows():
            with self.sidecar.client() as c:
                return {partition: [(k["namespace"], k["vendor"]) for k in
                                    c.get(f"/engine/partitions/{partition}/keys-in-cloud").json()["keys"]]
                        for partition in ("cust-1", "cust-2")}

        for partition in ("cust-1", "cust-2"):
            self._asked(partition)
            self._vendor_key(partition, "llm/openai", cloudUpdatedAt="2026-12-20T00:00:00Z")
        self.assertEqual(rows(), {"cust-1": [("llm", "openai")], "cust-2": [("llm", "openai")]})
        with self.sidecar.client() as c:
            said = c.post("/engine/partitions/cust-1/key-set", json={"namespace": "llm", "vendor": "openai"})
            self.assertEqual((said.status_code, said.json()), (200, {"set": True}))
            self.assertEqual(rows(), {"cust-1": [], "cust-2": [("llm", "openai")]}, "the cloud has the one before it")
            self.assertNotEqual(self._vendor_rows("cust-1")["llm/openai"]["setOn"], "website", "it was set on this Mac, so the cloud's doesn't replace it")
            for where, body in (("bad%20id", {"namespace": "llm", "vendor": "openai"}), ("cust-1", {"namespace": "tool", "vendor": "openai"}),
                                ("cust-1", {"namespace": "llm", "vendor": "../x"}), ("cust-1", {"namespace": "llm"}), ("cust-1", [])):
                self.assertEqual(c.post(f"/engine/partitions/{where}/key-set", json=body).status_code, 400, (where, body))
